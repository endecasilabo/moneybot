from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Callable
from unittest.mock import ANY, MagicMock, patch
import os
import unittest

import yaml

from src.jobs import BarsJob, Config, Job, Spec

ENV = {
    "GCP_PROJECT": "p",
    "BQ_DATASET": "external",
    "BQ_LOCATION": "US",
    "ALPACA_KEY": "key",
    "ALPACA_SECRET": "secret",
}

VALID: dict[str, Any] = {
    "env": {
        "project": "env.GCP_PROJECT",
        "dataset": "env.BQ_DATASET",
        "location": "env.BQ_LOCATION",
        "alpaca_key": "env.ALPACA_KEY",
        "alpaca_secret": "env.ALPACA_SECRET",
        "feed": "sip",
        "mode": "live",
    },
    "schemas": {"bar": "./bar.yml"},
    "symbols": [{"base": ["spy"]}, {"tech": ["QQQ", "aapl"]}],
    "jobs": {
        "hourly_bar": {
            "timeframe": "1Hour",
            "schema": "schemas.bar",
            "run": "ext_run",
            "bars": "ext_bar",
            "delay_minutes": 15,
        },
    },
    "runs": {
        "hourly": {
            "jobs": {"hourly_bar": {"symbols": ["symbols.base", "symbols.tech"]}}
        }
    },
}


def load(change: Callable[[dict[str, Any]], None] | None = None) -> Config:
    """Write VALID (after change) to a temp file and load it the way the container does."""
    raw = deepcopy(VALID)
    if change is not None:
        change(raw)
    with TemporaryDirectory() as tmp:
        path = Path(tmp) / "config.yml"
        path.write_text(yaml.safe_dump(raw))
        with patch.dict(os.environ, {"BOT_CONFIG": str(path)}):
            return Config.load()


class TestConfigLoad(unittest.TestCase):
    def test_valid_config(self) -> None:
        cfg = load()
        self.assertEqual(cfg.env["alpaca_key"], "ALPACA_KEY")
        self.assertEqual(cfg.fixed, {"feed": "sip", "mode": "live"})
        spec = cfg.calls("hourly")[0].spec
        self.assertEqual(
            spec.symbols, ["SPY", "QQQ", "AAPL"]
        )  # groups joined, tickers upper-cased
        self.assertEqual(
            (spec.run, spec.bars, spec.timeframe), ("ext_run", "ext_bar", "1Hour")
        )
        self.assertTrue(Path(spec.schema).is_absolute())
        self.assertEqual(Path(spec.schema).name, "bar.yml")

    def test_symbols_as_a_mapping(self) -> None:
        cfg = load(lambda raw: raw.update(symbols={"base": ["spy"], "tech": ["qqq"]}))
        self.assertEqual(cfg.calls("hourly")[0].spec.symbols, ["SPY", "QQQ"])

    def test_unknown_run_stops_the_process(self) -> None:
        with self.assertRaisesRegex(SystemExit, "unknown run nope"):
            load().calls("nope")

    def test_bad_configs_stop_with_a_clear_message(self) -> None:
        cases: dict[str, tuple[Callable[[dict[str, Any]], None], str]] = {
            "env name without prefix": (
                lambda r: r["env"].update(project="GCP_PROJECT"),
                "env.<NAME>",
            ),
            "env name empty": (lambda r: r["env"].update(project="env."), "env.<NAME>"),
            "env key missing": (lambda r: r["env"].pop("alpaca_key"), "env.alpaca_key"),
            "env not a mapping": (lambda r: r.update(env="x"), "env must be a mapping"),
            "paper mode": (
                lambda r: r["env"].update(mode="paper"),
                "env.mode must be live",
            ),
            "iex feed": (lambda r: r["env"].update(feed="iex"), "env.feed must be sip"),
            "no schemas": (lambda r: r.update(schemas={}), "schemas must be a mapping"),
            "no jobs": (lambda r: r.update(jobs={}), "jobs must be a mapping"),
            "no runs": (lambda r: r.update(runs={}), "runs must be a mapping"),
            "schema ref without prefix": (
                lambda r: r["jobs"]["hourly_bar"].update(schema="bar"),
                "schemas.<name>",
            ),
            "schema ref not defined": (
                lambda r: r["jobs"]["hourly_bar"].update(schema="schemas.x"),
                "missing schema x",
            ),
            "job field missing": (
                lambda r: r["jobs"]["hourly_bar"].pop("bars"),
                "hourly_bar.bars",
            ),
            "job kind unknown": (
                lambda r: r["jobs"]["hourly_bar"].update(kind="x"),
                "hourly_bar.kind must be one of",
            ),
            "run uses unknown job": (
                lambda r: r["runs"]["hourly"]["jobs"].update(
                    other={"symbols": ["symbols.base"]}
                ),
                "unknown job other",
            ),
            "symbol ref without prefix": (
                lambda r: r["runs"]["hourly"]["jobs"]["hourly_bar"].update(
                    symbols=["base"]
                ),
                "symbols.<name>",
            ),
            "symbol group missing": (
                lambda r: r["runs"]["hourly"]["jobs"]["hourly_bar"].update(
                    symbols=["symbols.zzz"]
                ),
                "missing symbol group zzz",
            ),
            "empty symbol group": (
                lambda r: r.update(symbols=[{"base": []}]),
                "must be a list",
            ),
            "symbols wrong type": (
                lambda r: r.update(symbols="SPY"),
                "symbols must be",
            ),
        }
        for label, (change, message) in cases.items():
            with self.subTest(label), self.assertRaisesRegex(SystemExit, message):
                load(change)


class TestGuard(unittest.TestCase):
    def spec(self, mode: str = "live") -> Spec:
        return Spec(
            "j",
            "1Hour",
            "sip",
            mode,
            ["SPY"],
            "s.yml",
            "ext_run",
            "ext_bar",
            15,
            "bars",
        )

    def test_live_with_default_url_passes(self) -> None:
        with patch.dict(os.environ):
            os.environ.pop("APCA_API_BASE_URL", None)
            self.spec().guard()

    def test_paper_mode_is_refused(self) -> None:
        with self.assertRaisesRegex(SystemExit, "mode must be live"):
            self.spec("paper").guard()

    def test_paper_url_is_refused(self) -> None:
        with patch.dict(
            os.environ, {"APCA_API_BASE_URL": "https://PAPER-api.alpaca.markets"}
        ):
            with self.assertRaisesRegex(SystemExit, "paper URL refused"):
                self.spec().guard()

    def test_with_symbols_copies_the_rest(self) -> None:
        copy = self.spec().with_symbols(["QQQ"])
        self.assertEqual(
            (copy.symbols, copy.name, copy.bars), (["QQQ"], "j", "ext_bar")
        )


class TestRequire(unittest.TestCase):
    def test_all_env_vars_set(self) -> None:
        with patch.dict(os.environ, ENV):
            load().require()

    def test_missing_env_var_names_it(self) -> None:
        with patch.dict(os.environ, ENV):
            os.environ.pop("ALPACA_SECRET")
            with self.assertRaisesRegex(SystemExit, "missing env ALPACA_SECRET"):
                load().require()


class TestSymbols(unittest.TestCase):
    def test_a_ticker_listed_twice_runs_once_in_order(self) -> None:
        def change(raw: dict[str, Any]) -> None:
            raw["symbols"] = [
                {"base": ["SPY", "qqq", "spy"]},
                {"tech": ["QQQ", "AAPL"]},
            ]

        symbols = load(change).calls("hourly")[0].spec.symbols
        self.assertEqual(symbols, ["SPY", "QQQ", "AAPL"])


class TestBarsJob(unittest.TestCase):
    def test_sums_rows_over_every_symbol(self) -> None:
        spec = load().calls("hourly")[0].spec
        with (
            patch.dict(os.environ, ENV),
            patch("src.jobs.Bars.collect_many", return_value=9) as collect,
        ):
            detail = BarsJob.run(object(), "run", load(), spec)
        self.assertEqual(detail, "bars=9")
        collect.assert_called_once_with(
            ["SPY", "QQQ", "AAPL"],
            "sip",
            "ext_bar",
            "1Hour",
            spec.schema,
            15,
            ANY,
            "key",
            "secret",
            backfill=False,
        )

    def test_backfill_kind_calls_backfill_not_collect(self) -> None:
        spec = load().calls("hourly")[0].spec
        spec.kind = "backfill"
        with (
            patch.dict(os.environ, ENV),
            patch("src.jobs.Bars.collect_many", return_value=6) as collect,
        ):
            detail = BarsJob.run(object(), "run", load(), spec)
        self.assertEqual(detail, "bars=6")
        self.assertIs(collect.call_args.kwargs["backfill"], True)


class TestJobRun(unittest.TestCase):
    def run_job(self, name: str, outcome: object) -> tuple:
        """Run Job.run with a fake BigQuery and a fake bars job. outcome is a result or an exception."""
        out, err = StringIO(), StringIO()
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.yml"
            path.write_text(yaml.safe_dump(VALID))
            with (
                patch.dict(os.environ, {**ENV, "BOT_CONFIG": str(path)}),
                patch("src.jobs.DB.connect", return_value=MagicMock()),
                patch("src.jobs.DB.start_run", return_value="run-1") as start,
                patch("src.jobs.DB.finish_run") as finish,
                patch(
                    "src.jobs.BarsJob.run",
                    side_effect=outcome if isinstance(outcome, Exception) else None,
                    return_value=outcome,
                ) as bars,
                redirect_stdout(out),
                redirect_stderr(err),
            ):
                try:
                    Job.run(name)
                    code = None
                except SystemExit as exc:
                    code = exc.code
        return code, out.getvalue(), err.getvalue(), start, finish, bars

    def test_success_marks_the_run_ok(self) -> None:
        code, out, _, start, finish, bars = self.run_job("hourly", "bars=5")
        self.assertIsNone(code)
        self.assertIn("status=ok detail=bars=5", out)
        start.assert_called_once()
        self.assertEqual(start.call_args.args[1:], ("hourly_bar", "ext_run"))
        self.assertEqual(
            finish.call_args.args[1:], ("run-1", "ok", "bars=5", "ext_run")
        )
        bars.assert_called_once()

    def test_failure_marks_the_run_error_and_exits_1(self) -> None:
        code, _, err, _, finish, _ = self.run_job("hourly", RuntimeError("boom"))
        self.assertEqual(code, 1)
        self.assertIn("status=error detail=boom", err)
        self.assertEqual(
            finish.call_args.args[1:], ("run-1", "error", "boom", "ext_run")
        )

    def test_unknown_run_does_no_work(self) -> None:
        code, _, _, start, finish, bars = self.run_job("snapshot", "bars=0")
        self.assertEqual(code, "unknown run snapshot")
        start.assert_not_called()
        finish.assert_not_called()
        bars.assert_not_called()


if __name__ == "__main__":
    unittest.main()
