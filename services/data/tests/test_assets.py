from datetime import datetime
from pathlib import Path
from unittest.mock import patch
import unittest

from src.assets import Assets

SCHEMA = Path(__file__).resolve().parents[1] / "dbt/models/external/asset.yml"


class TestAssets(unittest.TestCase):
    def test_writes_one_row_from_raw_alpaca_dict(self) -> None:
        asset = {
            "name": "SPDR S&P 500 ETF Trust",
            "exchange": "TXSE",
            "class": "us_equity",
            "status": "active",
            "tradable": True,
            "marginable": True,
            "shortable": True,
            "easy_to_borrow": True,
            "fractionable": True,
        }
        with (
            patch("src.assets.TradingClient") as ctor,
            patch("src.assets.DB.insert") as insert,
        ):
            ctor.return_value.get_asset.return_value = asset
            count = Assets("SPY", "ext_asset", str(SCHEMA)).collect(
                object(), "key", "secret"
            )
        self.assertEqual(count, 1)
        ctor.assert_called_once_with("key", "secret", paper=False, raw_data=True)
        ctor.return_value.get_asset.assert_called_once_with("SPY")
        columns, rows = insert.call_args.args[2], insert.call_args.args[3]
        row = dict(zip([str(c["name"]) for c in columns], rows[0]))
        self.assertEqual(row["symbol"], "SPY")
        self.assertEqual(row["exchange"], "TXSE")
        self.assertEqual(row["asset_class"], "us_equity")
        self.assertEqual(row["status"], "active")
        self.assertIs(row["fractionable"], True)
        self.assertIsInstance(row["checked_at"], datetime)

    def test_collect_many_fetches_once_and_skips_missing(self) -> None:
        spy = {
            "symbol": "SPY",
            "name": "SPDR S&P 500 ETF Trust",
            "exchange": "ARCA",
            "class": "us_equity",
            "status": "active",
            "tradable": True,
            "marginable": True,
            "shortable": True,
            "easy_to_borrow": True,
            "fractionable": True,
        }
        with (
            patch("src.assets.TradingClient") as ctor,
            patch("src.assets.DB.insert") as insert,
        ):
            ctor.return_value.get_all_assets.return_value = [spy]
            count = Assets.collect_many(
                ["SPY", "UNKNOWN"], "ext_asset", str(SCHEMA), object(), "key", "secret"
            )
        self.assertEqual(count, 1)
        ctor.assert_called_once_with("key", "secret", paper=False, raw_data=True)
        ctor.return_value.get_all_assets.assert_called_once()
        self.assertEqual(len(insert.call_args.args[3]), 1)


if __name__ == "__main__":
    unittest.main()
