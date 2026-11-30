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
            DB.latest(
                client,
                self.table,
                self.timestamp_column,
                {
                    "symbol": self.symbol,
                    "feed": self.feed,
                    "timeframe": self.timeframe,
                },
            ),
        )
        end = datetime.now(UTC) - self.delay
        if start >= end:
            # Last stored bar is inside the delay window. Alpaca refuses that range.
            return 0
        data = StockHistoricalDataClient(
            key,
            secret,
        )
        request = StockBarsRequest(
            symbol_or_symbols=self.symbol,
            # ponytail: only 1Hour is fetched. self.timeframe is a label stored in each row, not parsed.
            # Upgrade path: map the label to a TimeFrame before adding another size.
            timeframe=TimeFrame.Hour,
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
