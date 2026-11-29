from datetime import UTC, datetime, timedelta
import os
import unittest

from alpaca.data.enums import DataFeed
from alpaca.data.historical import StockHistoricalDataClient
from alpaca.data.requests import StockBarsRequest
from alpaca.data.timeframe import TimeFrame

# Skipped when the keys are not in the environment. CI unit tests do not export them.
# Run locally: export ALPACA_KEY and ALPACA_SECRET, then run the unit tests.
KEY = os.environ.get("ALPACA_KEY", "")
SECRET = os.environ.get("ALPACA_SECRET", "")
HAS_KEYS = bool(KEY and SECRET)


class TestAlpacaSecrets(unittest.TestCase):
    @unittest.skipUnless(HAS_KEYS, "ALPACA_KEY and ALPACA_SECRET are not set")
    def test_keys_have_no_spaces_or_newlines(self) -> None:
        # The Infra secrets action writes the value with printf. A stray newline breaks auth.
        for name, value in (("ALPACA_KEY", KEY), ("ALPACA_SECRET", SECRET)):
            self.assertEqual(value, value.strip(), f"{name} has spaces or a newline")
            self.assertNotIn(" ", value, f"{name} has a space")

    @unittest.skipUnless(HAS_KEYS, "ALPACA_KEY and ALPACA_SECRET are not set")
    def test_live_key_prefix(self) -> None:
        # The job refuses paper. A live key starts with AK. A paper key starts with PK.
        self.assertTrue(
            KEY.startswith("AK"), "ALPACA_KEY is not a live key (expected prefix AK)"
        )

    @unittest.skipUnless(HAS_KEYS, "ALPACA_KEY and ALPACA_SECRET are not set")
    def test_data_api_accepts_keys(self) -> None:
        # Same call as src/bars.py: SPY, 1Hour, SIP, split-adjusted. One bar is enough.
        client = StockHistoricalDataClient(KEY, SECRET)
        request = StockBarsRequest(
            symbol_or_symbols="SPY",
            timeframe=TimeFrame.Hour,
            start=datetime.now(UTC) - timedelta(days=7),
            end=datetime.now(UTC),
            limit=1,
            feed=DataFeed.SIP,
        )
        bars = client.get_stock_bars(request)
        self.assertIn("SPY", bars.data, "Alpaca returned no SPY bars")


if __name__ == "__main__":
    unittest.main()
