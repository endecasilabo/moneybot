from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from uuid import uuid4

from alpaca.data.historical import StockHistoricalDataClient
from alpaca.data.enums import Adjustment, DataFeed
from alpaca.data.requests import StockBarsRequest
from alpaca.data.timeframe import TimeFrame
from google.cloud.bigquery import Client

from src.db import DB


class Bars:
    """Pulls SIP bars for one symbol from Alpaca and appends them to one BigQuery table.

    The schema file decides which columns are written. A bar is keyed by symbol, feed,
    timeframe, and its open time (ts).
    """

    timestamp_column: str = "ts"
    _FRAMES = {"1Hour": TimeFrame.Hour, "1Day": TimeFrame.Day}
    _BATCH = 100
    # Rows held before a write. Each write costs a few seconds, so small batches share one.
    _FLUSH = 100_000
    # New symbols get 90 days of hourly bars, the window the dashboard charts. Older hours: run backfill.
    _FIRST_HOURLY = timedelta(days=90)

    @classmethod
    def collect_many(
        cls,
        symbols: list[str],
        feed: str,
        table: str,
        timeframe: str,
        schema: str,
        delay_minutes: int,
        client: Client,
        key: str,
        secret: str,
        backfill: bool = False,
    ) -> int:
        """Fetch bars for many symbols using one BQ bounds query and batched Alpaca requests."""
        if feed != "sip":
            raise RuntimeError("feed must be sip")
        if timeframe not in cls._FRAMES:
            raise RuntimeError(f"timeframe must be one of {sorted(cls._FRAMES)}")
        columns = DB.parse_schema(schema)
        now = datetime.now(UTC)
        default_end = now - timedelta(minutes=delay_minutes)
        bounds = DB.bounds(
            client,
            table,
            cls.timestamp_column,
            {"feed": feed, "timeframe": timeframe},
            "min" if backfill else "max",
        )
        first_start = (
            now - cls._FIRST_HOURLY
            if timeframe == "1Hour"
            else datetime(2016, 1, 1, tzinfo=UTC)
        )
        ranges: list[tuple[str, datetime, datetime]] = []
        for symbol in symbols:
            bound = bounds.get(symbol)
            if backfill:
                start = datetime(now.year, 1, 1, tzinfo=UTC)
                end = (
                    min(default_end, DB.aware(bound) - timedelta(microseconds=1))
                    if bound is not None
                    else default_end
                )
            else:
                start = (
                    first_start
                    if bound is None
                    else DB.aware(bound) + timedelta(microseconds=1)
                )
                end = default_end
            if start < end:
                ranges.append((symbol, start, end))
        if not ranges:
            return 0
        # Sort by start so symbols with similar cursors land in the same batch.
        ranges.sort(key=lambda item: item[1])
        data = StockHistoricalDataClient(key, secret)
        total = 0
        rows: list[tuple[Any, ...]] = []
        for i in range(0, len(ranges), cls._BATCH):
            chunk = ranges[i : i + cls._BATCH]
            request = StockBarsRequest(
                symbol_or_symbols=[sym for sym, _, _ in chunk],
                timeframe=cls._FRAMES[timeframe],
                start=min(s for _, s, _ in chunk),
                end=max(e for _, _, e in chunk),
                limit=None,
                adjustment=Adjustment.SPLIT,
                feed=DataFeed.SIP,
            )
            barset = data.get_stock_bars(request)
            for sym, sym_start, sym_end in chunk:
                helper = cls(sym, feed, table, timeframe, schema, delay_minutes)
                helper.columns = columns
                for bar in helper.iterator(barset):
                    ts = DB.aware(bar.timestamp)
                    if sym_start <= ts <= sym_end:
                        rows.append(helper.row(bar))
            # Only whole batches are written, so a killed run resumes per symbol without gaps.
            if len(rows) >= cls._FLUSH:
                DB.insert(client, table, columns, rows)
                total += len(rows)
                rows = []
        DB.insert(client, table, columns, rows)
        return total + len(rows)

    def __init__(
        self,
        symbol: str,
        feed: str,
        table: str,
        timeframe: str,
        schema: str,
        delay_minutes: int,
    ) -> None:
        """Refuse any feed but sip, then load the column list from the schema file."""
        if feed != "sip":
            raise RuntimeError("feed must be sip")
        if timeframe not in self._FRAMES:
            raise RuntimeError(f"timeframe must be one of {sorted(self._FRAMES)}")
        self.symbol = symbol
        self.feed = feed
        self.table = table
        self.timeframe = timeframe
        self.schema = schema
        self.delay = timedelta(minutes=delay_minutes)
        self.columns = DB.parse_schema(
            schema,
        )

    def collect(
        self,
        client: Client,
        run_id: str,
        key: str,
        secret: str,
    ) -> int:
        """Fetch every bar after the last stored one, write them, and return the row count.

        run_id is not used yet. The signature matches the job runner.
        """
        del run_id
        start = self.cursor(
            DB.latest(client, self.table, self.timestamp_column, self.where()),
        )
        return self.fetch(client, key, secret, start, datetime.now(UTC) - self.delay)

    def backfill(
        self,
        client: Client,
        run_id: str,
        key: str,
        secret: str,
    ) -> int:
        """Fetch Jan 1 of this year up to just before the first stored bar. Never rewrites a stored bar.

        With no stored bars the range runs to now minus the delay. run_id is not used yet.
        """
        del run_id
        now = datetime.now(UTC)
        end = now - self.delay
        first = DB.earliest(client, self.table, self.timestamp_column, self.where())
        if first is not None:
            end = min(end, DB.aware(first) - timedelta(microseconds=1))
        return self.fetch(
            client, key, secret, datetime(now.year, 1, 1, tzinfo=UTC), end
        )

    def fetch(
        self,
        client: Client,
        key: str,
        secret: str,
        start: datetime,
        end: datetime,
    ) -> int:
        """Request bars from start to end, write them, and return the row count.

        An empty range makes no request. Alpaca refuses a start that is not before the end.
        """
        if start >= end:
            return 0
        data = StockHistoricalDataClient(
            key,
            secret,
        )
        request = StockBarsRequest(
            symbol_or_symbols=self.symbol,
            timeframe=self._FRAMES[self.timeframe],
            start=start,
            end=end,
            limit=None,
            adjustment=Adjustment.SPLIT,
            feed=DataFeed.SIP,
        )
        fetched = self.iterator(
            data.get_stock_bars(request),
        )
        rows = list(
            map(
                self.row,
                fetched,
            ),
        )
        DB.insert(
            client,
            self.table,
            self.columns,
            rows,
        )
        return len(rows)

    def where(self) -> dict[str, str]:
        """Filter that picks this symbol, feed, and timeframe in the bars table."""
        return {
            "symbol": self.symbol,
            "feed": self.feed,
            "timeframe": self.timeframe,
        }

    def cursor(
        self,
        latest: datetime | None,
    ) -> datetime:
        """Where to start: 2016-01-01 on the first run, else just after the last stored bar."""
        if latest is None:
            return datetime(2016, 1, 1, tzinfo=UTC)
        # Start after the last insert. The same bar is not written again.
        return DB.aware(latest) + timedelta(microseconds=1)

    def row(
        self,
        bar: Any,
    ) -> tuple[Any, ...]:
        """Build one row, in schema column order."""
        return tuple(
            map(
                lambda column: self.value(
                    column,
                    bar,
                ),
                self.columns,
            ),
        )

    def value(
        self,
        column: dict[str, Any],
        bar: Any,
    ) -> Any:
        """Value of one column. The job fills the key columns. Alpaca fills the rest by name."""
        name = str(column["name"])
        if name == "id":
            return uuid4()
        if name == "symbol":
            return self.symbol
        if name == "feed":
            return self.feed
        if name == "timeframe":
            return self.timeframe
        if name == "ts":
            return DB.aware(bar.timestamp)
        return self.cast(
            str(column["data_type"]),
            getattr(bar, name),
        )

    def cast(
        self,
        kind: str,
        raw: Any,
    ) -> Any:
        """Convert an Alpaca value to the schema type. Numbers go through str, so no float error."""
        if raw is None:
            return None
        if kind == "numeric":
            return Decimal(str(raw))
        if kind == "integer":
            return int(raw)
        if kind == "string":
            return str(raw)
        if kind == "timestamp":
            return DB.aware(raw)
        if kind == "uuid":
            return raw
        raise RuntimeError(f"unknown type {kind}")

    def iterator(
        self,
        barset: Any,
    ) -> list[Any]:
        """Alpaca returns a BarSet or a plain dict. Give back this symbol's bars, or [] if none."""
        data = getattr(barset, "data", None)
        if isinstance(data, dict) and self.symbol in data:
            return list(data[self.symbol])
        if isinstance(barset, dict) and self.symbol in barset:
            return list(barset[self.symbol])
        return []
