from pathlib import Path
from unittest.mock import patch
import os
import unittest

import yaml

from src.jobs import Config

ROOT = Path(__file__).resolve().parents[3]


class TestConfig(unittest.TestCase):
    def test_etf_run_loads_the_universe_file(self) -> None:
        path = ROOT / "services/data/config.yml"
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            calls = Config.load().calls("etf")
        kinds = {call.spec.name: call.spec.kind for call in calls}
        self.assertEqual(
            kinds, {"asset": "asset", "hourly_bar": "bars", "daily_bar": "bars"}
        )
        symbols = calls[0].spec.symbols
        self.assertEqual(len(symbols), 5884)
        self.assertEqual(len(set(symbols)), len(symbols))
        self.assertEqual(symbols[:3], ["VOO", "IVV", "SPY"])

    def test_backfill_run_fills_both_timeframes_for_the_universe(self) -> None:
        path = ROOT / "services/data/config.yml"
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            calls = Config.load().calls("backfill")
        found = {
            call.spec.name: (call.spec.kind, call.spec.timeframe) for call in calls
        }
        self.assertEqual(
            found,
            {
                "hourly_backfill": ("backfill", "1Hour"),
                "daily_backfill": ("backfill", "1Day"),
            },
        )
        self.assertEqual(len(calls[0].spec.symbols), 5884)

    def test_hourly_run_builds_dbt_only_after_the_bars(self) -> None:
        path = ROOT / "services/data/config.yml"
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            calls = Config.load().calls("hourly")
        self.assertEqual(
            [(call.spec.name, call.spec.kind) for call in calls],
            [
                ("asset", "asset"),
                ("hourly_bar", "bars"),
                ("dbt_build", "dbt"),
                ("ui_build", "ui"),
            ],
        )

    def test_daily_run_builds_dbt_only_after_the_bars(self) -> None:
        path = ROOT / "services/data/config.yml"
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            calls = Config.load().calls("daily")
        self.assertEqual(
            [(call.spec.name, call.spec.kind) for call in calls],
            [("daily_bar", "bars"), ("dbt_build", "dbt"), ("ui_build", "ui")],
        )

    def test_dbt_run_has_one_job_and_no_symbols(self) -> None:
        path = ROOT / "services/data/config.yml"
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            calls = Config.load().calls("dbt")
        self.assertEqual(
            [(call.spec.name, call.spec.kind, call.spec.symbols) for call in calls],
            [("dbt_build", "dbt", [])],
        )

    def test_env_names_are_in_environment(self) -> None:
        config = yaml.safe_load((ROOT / "services/data/config.yml").read_text())
        catalog = yaml.safe_load((ROOT / "environment.yml").read_text())
        prod = catalog["prod"]
        roles = ("project", "dataset", "location", "alpaca_key", "alpaca_secret")
        names = []
        for role in roles:
            value = config["env"][role]
            self.assertTrue(value.startswith("env."))
            names.append(value.removeprefix("env."))
        missing = [name for name in names if name not in prod]
        self.assertEqual(missing, [])
        self.assertEqual(config["env"]["feed"], "sip")
        self.assertEqual(config["env"]["mode"], "live")
        self.assertEqual(config["symbols"], [{"etf": "./assets/etfs.txt"}])
        job = config["jobs"]["hourly_bar"]
        self.assertEqual(job["bars"], "ext_bar")
        self.assertEqual(job["schema"], "schemas.bar")
        self.assertEqual(
            config["runs"]["hourly"]["jobs"]["hourly_bar"]["symbols"], ["symbols.etf"]
        )
        schema = (ROOT / "services/data" / config["schemas"]["bar"]).resolve()
        self.assertTrue(schema.is_file())


if __name__ == "__main__":
    unittest.main()
