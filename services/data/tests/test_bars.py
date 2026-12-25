from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import UUID
import unittest

from alpaca.data.enums import Adjustment, DataFeed
from alpaca.data.timeframe import TimeFrame

from src.bars import Bars

SCHEMA = Path(__file__).resolve().parents[1] / "dbt/models/external/bar.yml"


def bar(hour: int = 14) -> SimpleNamespace:
    """A bar shaped like the Alpaca one. The timestamp is naive on purpose."""
    return SimpleNamespace(
        timestamp=datetime(2026, 11, 27, hour),
        open=1.5,
        high=2.0,
        low=1.0,
        close=1.75,
        volume=100.0,
        trade_count=5,
        vwap=1.6,
    )


def make() -> Bars:
    return Bars("SPY", "sip", "ext_bar", "1Hour", str(SCHEMA), 15)


class TestInit(unittest.TestCase):
    def test_only_sip_is_allowed(self) -> None:
        for feed in ("iex", "", "SIP"):
            with self.assertRaisesRegex(RuntimeError, "feed must be sip"):
                Bars("SPY", feed, "ext_bar", "1Hour", str(SCHEMA), 15)

    def test_columns_come_from_the_schema_file(self) -> None:
        names = [column["name"] for column in make().columns]
        self.assertEqual(
            names,
            [
                "id",
                "symbol",
                "feed",
                "timeframe",
                "ts",
                "open",
                "high",
                "low",
                "close",
                "volume",
                "trade_count",
                "vwap",
            ],
        )


class TestCursor(unittest.TestCase):
    def test_first_run_starts_in_2016(self) -> None:
        self.assertEqual(make().cursor(None), datetime(2016, 1, 1, tzinfo=UTC))

    def test_later_run_starts_just_after_the_last_bar(self) -> None:
        last = datetime(2026, 11, 27, 14, tzinfo=UTC)
        self.assertEqual(make().cursor(last), last + timedelta(microseconds=1))

    def test_naive_last_bar_is_taken_as_utc(self) -> None:
        self.assertEqual(make().cursor(datetime(2026, 1, 1)).tzinfo, UTC)


class TestCast(unittest.TestCase):
    def test_types(self) -> None:
        b = make()
        self.assertEqual(
            b.cast("numeric", 1.1), Decimal("1.1")
        )  # through str, so no float noise
        self.assertEqual(b.cast("integer", 5.0), 5)
        self.assertEqual(b.cast("string", 7), "7")
        self.assertEqual(b.cast("timestamp", datetime(2026, 1, 1)).tzinfo, UTC)
        self.assertEqual(b.cast("uuid", "x"), "x")

    def test_none_stays_none(self) -> None:
        for kind in ("numeric", "integer", "string", "timestamp", "uuid"):
            self.assertIsNone(make().cast(kind, None))

    def test_unknown_type_is_an_error(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "unknown type"):
            make().cast("blob", 1)


class TestIterator(unittest.TestCase):
    def test_barset_with_data_attribute(self) -> None:
        self.assertEqual(make().iterator(SimpleNamespace(data={"SPY": (1, 2)})), [1, 2])

    def test_plain_dict(self) -> None:
        self.assertEqual(make().iterator({"SPY": [1]}), [1])

    def test_other_symbol_or_nothing_is_empty(self) -> None:
        self.assertEqual(make().iterator(SimpleNamespace(data={"QQQ": [1]})), [])
        self.assertEqual(make().iterator({}), [])
        self.assertEqual(make().iterator(None), [])


class TestRow(unittest.TestCase):
    def test_row_follows_schema_order_and_types(self) -> None:
        row = make().row(bar())
        names = [column["name"] for column in make().columns]
        item = dict(zip(names, row))
        self.assertEqual(len(row), len(names))
        self.assertIsInstance(item["id"], UUID)
        self.assertEqual(
            (item["symbol"], item["feed"], item["timeframe"]), ("SPY", "sip", "1Hour")
        )
        self.assertEqual(item["ts"], datetime(2026, 11, 27, 14, tzinfo=UTC))
        self.assertEqual(item["open"], Decimal("1.5"))
        self.assertEqual(item["trade_count"], 5)

    def test_each_row_gets_its_own_id(self) -> None:
        b = make()
        self.assertNotEqual(b.row(bar())[0], b.row(bar())[0])


class TestBackfill(unittest.TestCase):
    def backfill(self, first: datetime | None) -> tuple:
        client = MagicMock()
        client.get_stock_bars.return_value = SimpleNamespace(data={"SPY": [bar(14)]})
        with (
            patch("src.bars.StockHistoricalDataClient", return_value=client) as ctor,
            patch("src.bars.DB.earliest", return_value=first),
            patch("src.bars.DB.insert") as insert,
        ):
            count = make().backfill(object(), "run", "key", "secret")
        return count, ctor, client, insert

    def test_with_no_stored_bars_it_fills_jan_1_to_now_minus_the_delay(self) -> None:
        before = datetime.now(UTC)
        count, _, client, _ = self.backfill(None)
        request = client.get_stock_bars.call_args.args[0]
        self.assertEqual(count, 1)
        self.assertEqual(request.start, datetime(before.year, 1, 1))
        wanted = before.replace(tzinfo=None) - timedelta(minutes=15)
        self.assertLess(abs(request.end - wanted), timedelta(seconds=5))

    def test_it_stops_just_before_the_first_stored_bar(self) -> None:
        jan1 = datetime(datetime.now(UTC).year, 1, 1, tzinfo=UTC)
        first = jan1 + (datetime.now(UTC) - jan1) / 2
        _, _, client, _ = self.backfill(first)
        request = client.get_stock_bars.call_args.args[0]
        self.assertEqual(
            request.end, first.replace(tzinfo=None) - timedelta(microseconds=1)
        )

    def test_first_stored_bar_before_jan_1_makes_no_request(self) -> None:
        first = datetime(datetime.now(UTC).year - 1, 6, 1, tzinfo=UTC)
        count, ctor, _, insert = self.backfill(first)
        self.assertEqual(count, 0)
        ctor.assert_not_called()
        insert.assert_not_called()


class TestTimeframes(unittest.TestCase):
    def test_1day_is_requested_as_daily_bars(self) -> None:
        client = MagicMock()
        client.get_stock_bars.return_value = SimpleNamespace(data={"SPY": []})
        bars = Bars("SPY", "sip", "ext_bar", "1Day", str(SCHEMA), 15)
        with (
            patch("src.bars.StockHistoricalDataClient", return_value=client),
            patch("src.bars.DB.latest", return_value=None),
            patch("src.bars.DB.insert"),
        ):
            bars.collect(object(), "run", "key", "secret")
        request = client.get_stock_bars.call_args.args[0]
        self.assertEqual(str(request.timeframe), str(TimeFrame.Day))

    def test_other_timeframes_are_refused(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "timeframe must be one of"):
            Bars("SPY", "sip", "ext_bar", "5Min", str(SCHEMA), 15)


class TestCollect(unittest.TestCase):
    def collect(self, bars: list, latest: datetime | None) -> tuple:
        client = MagicMock()
        client.get_stock_bars.return_value = SimpleNamespace(data={"SPY": bars})
        with (
            patch("src.bars.StockHistoricalDataClient", return_value=client) as ctor,
            patch("src.bars.DB.latest", return_value=latest),
            patch("src.bars.DB.insert") as insert,
        ):
            count = make().collect(object(), "run", "key", "secret")
        return count, ctor, client.get_stock_bars.call_args.args[0], insert

    def test_first_run_backfills_from_2016_and_writes_every_bar(self) -> None:
        count, ctor, request, insert = self.collect([bar(14), bar(15)], None)
        self.assertEqual(count, 2)
        ctor.assert_called_once_with("key", "secret")
        # alpaca-py keeps the request time as naive UTC.
        self.assertEqual(request.start, datetime(2016, 1, 1))
        self.assertEqual(request.feed, DataFeed.SIP)
        self.assertEqual(request.adjustment, Adjustment.SPLIT)
        self.assertEqual(insert.call_args.args[1], "ext_bar")
        self.assertEqual(len(insert.call_args.args[3]), 2)

    def test_later_run_starts_after_the_last_stored_bar(self) -> None:
        last = datetime(2026, 11, 27, 14, tzinfo=UTC)
        _, _, request, _ = self.collect([bar()], last)
        self.assertEqual(request.start, datetime(2026, 11, 27, 14, 0, 0, 1))

    def test_last_bar_inside_the_delay_window_skips_the_request(self) -> None:
        with (
            patch("src.bars.DB.latest", return_value=datetime.now(UTC)),
            patch("src.bars.StockHistoricalDataClient") as ctor,
        ):
            self.assertEqual(make().collect(object(), "run", "key", "secret"), 0)
        ctor.return_value.get_stock_bars.assert_not_called()

    def test_no_new_bars_writes_nothing(self) -> None:
        count, _, _, insert = self.collect([], datetime(2026, 11, 27, tzinfo=UTC))
        self.assertEqual(count, 0)
        self.assertEqual(insert.call_args.args[3], [])


class TestCollectMany(unittest.TestCase):
    def collect(self, timeframe: str, flush: int) -> tuple:
        symbols = [f"S{i}" for i in range(150)]
        client = MagicMock()
        client.get_stock_bars.side_effect = lambda request: {
            symbol: [bar()] for symbol in request.symbol_or_symbols
        }
        with (
            patch("src.bars.StockHistoricalDataClient", return_value=client),
            patch("src.bars.DB.bounds", return_value={}),
            patch("src.bars.DB.insert") as insert,
            patch.object(Bars, "_FLUSH", flush),
        ):
            count = Bars.collect_many(
                symbols, "sip", "ext_bar", timeframe, str(SCHEMA), 15, None, "k", "s"
            )
        sizes = [len(call.args[3]) for call in insert.call_args_list]
        return count, sizes, client.get_stock_bars.call_args.args[0].start

    def test_batches_share_a_write_until_the_flush_size(self) -> None:
        self.assertEqual(self.collect("1Day", 1000)[:2], (150, [150]))
        self.assertEqual(self.collect("1Day", 100)[:2], (150, [100, 50]))

    def test_new_symbols_start_in_2016_daily_and_90_days_back_hourly(self) -> None:
        self.assertEqual(self.collect("1Day", 1000)[2], datetime(2016, 1, 1))
        wanted = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=90)
        self.assertLess(
            abs(self.collect("1Hour", 1000)[2] - wanted), timedelta(seconds=5)
        )


if __name__ == "__main__":
    unittest.main()
