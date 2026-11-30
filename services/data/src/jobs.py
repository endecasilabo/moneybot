from pathlib import Path
from typing import Any
import sys
import os

from google.cloud.bigquery import Client
import yaml

from src.assets import Assets
from src.bars import Bars
from src.db import DB
from src.dbt_job import DbtJob


class Spec:
    """One job from config.yml, with its symbols filled in by the run that uses it."""

    _FIELDS = ("schema", "run", "bars")
    _KINDS = ("bars", "backfill", "asset", "dbt")

    def __init__(
        self,
        name: str,
        timeframe: str,
        feed: str,
        mode: str,
        symbols: list[str],
        schema: str,
        run: str,
        bars: str,
        delay_minutes: int,
        kind: str,
    ) -> None:
        self.name = name
        self.timeframe = timeframe
        self.feed = feed
        self.mode = mode
        self.symbols = symbols
        self.schema = schema
        self.run = run
        self.bars = bars
        self.delay_minutes = delay_minutes
        self.kind = kind

    def with_symbols(self, symbols: list[str]) -> "Spec":
        """Copy of this spec for a given symbol list. A job template is shared by many runs."""
        return Spec(
            self.name,
            self.timeframe,
            self.feed,
            self.mode,
            symbols,
            self.schema,
            self.run,
            self.bars,
            self.delay_minutes,
            self.kind,
        )

    def guard(self) -> None:
        """Stop the process unless the mode is live and the API URL is not a paper URL."""
        if self.mode != "live":
            raise SystemExit("mode must be live")
        base = os.environ.get("APCA_API_BASE_URL", Config.LIVE_TRADING_URL)
        if "paper" in base.lower():
            raise SystemExit("paper URL refused")


class Call:
    """One job to execute in a run. It only wraps a Spec."""

    def __init__(self, spec: Spec) -> None:
        self.spec = spec


class Config:
    """config.yml, parsed and checked.

    Values under env are env var NAMES (env.<NAME>), never secrets. Any bad section
    stops the process with a message that names the section.
    """

    LIVE_TRADING_URL = "https://api.alpaca.markets"
    _ENV_ROLES = ("project", "dataset", "location", "alpaca_key", "alpaca_secret")
    _FIXED = {"feed": "sip", "mode": "live"}

    def __init__(
        self, env: dict[str, str], fixed: dict[str, str], runs: dict[str, list[Call]]
    ) -> None:
        self.env = env
        self.fixed = fixed
        self.runs = runs

    @classmethod
    def load(cls) -> "Config":
        """Read the file at BOT_CONFIG and check env, schemas, symbols, jobs, and runs."""
        path = cls.path()
        raw = yaml.safe_load(path.read_text())
        if not isinstance(raw, dict):
            raise SystemExit(f"config must be a mapping: {path}")
        block = cls._strings(raw.get("env"), "env", cls._ENV_ROLES + tuple(cls._FIXED))
        env = {role: cls._env_name(block[role]) for role in cls._ENV_ROLES}
        fixed = {key: block[key] for key in cls._FIXED}
        for key, expected in cls._FIXED.items():
            if fixed[key] != expected:
                raise SystemExit(f"env.{key} must be {expected}")
        schemas = raw.get("schemas")
        if not isinstance(schemas, dict) or not schemas:
            raise SystemExit("schemas must be a mapping")
        groups = cls._groups(raw.get("symbols"), path.parent)
        jobs = raw.get("jobs")
        if not isinstance(jobs, dict) or not jobs:
            raise SystemExit("jobs must be a mapping")
        specs = {
            name: cls._spec(path, name, body, schemas, fixed)
            for name, body in jobs.items()
        }
        runs = cls._runs(raw.get("runs"), specs, groups)
        return cls(env, fixed, runs)

    def calls(self, name: str) -> list[Call]:
        """Jobs of one run, in order. Stops the process when the run name is unknown."""
        found = self.runs.get(name)
        if found is None:
            raise SystemExit(f"unknown run {name}")
        return found

    @staticmethod
    def path() -> Path:
        """BOT_CONFIG in the container. The repo path for a local run."""
        return Path(os.environ.get("BOT_CONFIG", "services/data/config.yml"))

    @staticmethod
    def _strings(section: Any, name: str, keys: tuple[str, ...]) -> dict[str, str]:
        if not isinstance(section, dict):
            raise SystemExit(f"{name} must be a mapping")
        values: dict[str, str] = {}
        for key in keys:
            value = section.get(key)
            if not isinstance(value, str) or not value.strip():
                raise SystemExit(f"{name}.{key} must be a string")
            values[key] = value.strip()
        return values

    @staticmethod
    def _env_name(value: str) -> str:
        prefix = "env."
        if not value.startswith(prefix) or value == prefix:
            raise SystemExit(f"env var reference must be env.<NAME>: {value}")
        return value[len(prefix) :]

    @staticmethod
    def _groups(section: Any, base: Path) -> dict[str, list[str]]:
        """Named symbol lists. Accepts {name: [..]} or [{name: [..]}]. Tickers are upper-cased.

        A group can also be a path to a text file of tickers, relative to base (the config folder).
        """
        items: list[tuple[Any, Any]] = []
        if isinstance(section, dict):
            items = list(section.items())
        elif isinstance(section, list):
            for item in section:
                if not isinstance(item, dict) or len(item) != 1:
                    raise SystemExit("each symbols entry must be one named list")
                items.extend(item.items())
        else:
            raise SystemExit("symbols must be a mapping or a list of named lists")
        groups: dict[str, list[str]] = {}
        for name, symbols in items:
            if not isinstance(name, str) or not name.strip():
                raise SystemExit("symbol group name must be a string")
            if isinstance(symbols, str):
                symbols = Config._symbols_file(base / symbols, name)
            if not isinstance(symbols, list) or not symbols:
                raise SystemExit(f"symbols.{name} must be a list")
            cleaned: list[str] = []
            for symbol in symbols:
                if not isinstance(symbol, str) or not symbol.strip():
                    raise SystemExit(f"symbols.{name} must be strings")
                cleaned.append(symbol.strip().upper())
            groups[name.strip()] = cleaned
        if not groups:
            raise SystemExit("symbols must name at least one group")
        return groups

    @staticmethod
    def _symbols_file(path: Path, name: str) -> list[Any]:
        """Read tickers from a text file: one per line, # starts a comment. Stops when there are none."""
        lines = (
            line.split("#", 1)[0].strip() for line in path.read_text().splitlines()
        )
        symbols = [line for line in lines if line]
        if not symbols:
            raise SystemExit(f"symbols.{name} file has no tickers: {path}")
        return symbols

    @staticmethod
    def _resolve(groups: dict[str, list[str]], refs: Any, where: str) -> list[str]:
        """Turn symbols.<name> references into one flat ticker list. where names the config path."""
        if not isinstance(refs, list) or not refs:
            raise SystemExit(f"{where}.symbols must be a list")
        found: list[str] = []
        prefix = "symbols."
        for ref in refs:
            if not isinstance(ref, str) or not ref.startswith(prefix) or ref == prefix:
                raise SystemExit(f"{where}.symbols entries must be symbols.<name>")
            name = ref[len(prefix) :]
            symbols = groups.get(name)
            if symbols is None:
                raise SystemExit(f"missing symbol group {name}")
            found.extend(symbols)
        # A ticker listed twice, in one group or two, runs once. Order is kept.
        return list(dict.fromkeys(found))

    @classmethod
    def _runs(
        cls, section: Any, specs: dict[str, Spec], groups: dict[str, list[str]]
    ) -> dict[str, list[Call]]:
        """Build each run's job list. Every job name must exist under jobs."""
        if not isinstance(section, dict) or not section:
            raise SystemExit("runs must be a mapping")
        runs: dict[str, list[Call]] = {}
        for name, body in section.items():
            jobs = body.get("jobs") if isinstance(body, dict) else None
            if not isinstance(name, str) or not name.strip():
                raise SystemExit("run name must be a string")
            if not isinstance(jobs, dict) or not jobs:
                raise SystemExit(f"{name}.jobs must be a mapping")
            calls: list[Call] = []
            for job_name, job_body in jobs.items():
                spec = specs.get(job_name)
                if spec is None:
                    raise SystemExit(f"{name} uses unknown job {job_name}")
                refs = job_body.get("symbols") if isinstance(job_body, dict) else None
                symbols = (
                    []
                    if spec.kind == "dbt"
                    else cls._resolve(groups, refs, f"{name}.{job_name}")
                )
                calls.append(Call(spec.with_symbols(symbols)))
            runs[name.strip()] = calls
        return runs

    @classmethod
    def _spec(
        cls,
        config: Path,
        name: str,
        body: Any,
        schemas: dict[str, Any],
        fixed: dict[str, str],
    ) -> Spec:
        """Build a Spec from one job entry. A relative schema path is read from the config file's folder."""
        if not isinstance(name, str) or not name.strip():
            raise SystemExit("job name must be a string")
        if not isinstance(body, dict):
            raise SystemExit(f"{name} must be a mapping")
        kind = body.get("kind", "bars")
        if kind not in Spec._KINDS:
            raise SystemExit(f"{name}.kind must be one of {list(Spec._KINDS)}")
        if kind == "dbt":
            # dbt has no bars, schema, or symbols. It only needs the run table for its status row.
            run = cls._strings(body, name, ("run",))["run"]
            return Spec(
                name.strip(),
                timeframe="",
                feed=fixed["feed"],
                mode=fixed["mode"],
                symbols=[],
                schema="",
                run=run,
                bars="",
                delay_minutes=0,
                kind=kind,
            )
        keys = Spec._FIELDS + (() if kind == "asset" else ("timeframe",))
        fields = cls._strings(body, name, keys)
        fields.setdefault("timeframe", "")
        # Asset jobs do not fetch bars, so they have no delay. Bar jobs must set one.
        delay = body.get("delay_minutes", 0 if kind == "asset" else None)
        if not isinstance(delay, int) or isinstance(delay, bool) or delay < 0:
            raise SystemExit(f"{name}.delay_minutes must be a whole number >= 0")
        ref = fields["schema"]
        prefix = "schemas."
        if not ref.startswith(prefix) or ref == prefix:
            raise SystemExit(f"{name}.schema must be schemas.<name>")
        key = ref[len(prefix) :]
        location = schemas.get(key)
        if not isinstance(location, str) or not location.strip():
            raise SystemExit(f"missing schema {key}")
        schema = Path(location.strip())
        if not schema.is_absolute():
            schema = config.parent / schema
        fields["schema"] = str(schema)
        return Spec(
            name.strip(),
            feed=fixed["feed"],
            mode=fixed["mode"],
            symbols=[],
            delay_minutes=delay,
            kind=kind,
            **fields,
        )

    def require(self) -> None:
        """Stop before any work if an env var named in the config is missing."""
        for env_name in self.env.values():
            DB.require_env(env_name)


class Job:
    """Entry point for one run name. The image entrypoint calls Job.run."""

    @staticmethod
    def run(name: str) -> None:
        """Run every job of the named run, in order. The first failure stops the process."""
        cfg = Config.load()
        calls = cfg.calls(name)
        cfg.require()
        for call in calls:
            spec = call.spec
            spec.guard()
            Job._one(cfg, name, spec)

    @staticmethod
    def _one(cfg: Config, name: str, spec: Spec) -> None:
        """Run one job inside a run row: status ok on success, status error and exit 1 on failure."""
        with DB.connect(cfg.env) as client:
            run_id = DB.start_run(client, spec.name, spec.run)
            try:
                if spec.kind == "dbt":
                    detail = DbtJob.run(Config.path().parent / "dbt")
                elif spec.kind == "asset":
                    detail = AssetJob.run(client, cfg, spec)
                else:
                    detail = BarsJob.run(client, run_id, cfg, spec)
            except Exception as exc:
                DB.finish_run(client, run_id, "error", str(exc), spec.run)
                print(f"{name} {spec.name} status=error detail={exc}", file=sys.stderr)
                raise SystemExit(1) from exc
            DB.finish_run(client, run_id, "ok", detail, spec.run)
            print(f"{name} {spec.name} status=ok detail={detail}")


class AssetJob:
    """The asset job: one ext_asset row per symbol of the spec, from Alpaca's asset endpoint."""

    @staticmethod
    def run(client: Client, cfg: Config, spec: Spec) -> str:
        """Write one row per symbol and return 'assets=<rows>'. Alpaca keys come from the env."""
        key = DB.require_env(cfg.env["alpaca_key"])
        secret = DB.require_env(cfg.env["alpaca_secret"])
        count = 0
        for symbol in spec.symbols:
            count += Assets(symbol, spec.bars, spec.schema).collect(client, key, secret)
        return f"assets={count}"


class BarsJob:
    """The bar job: collects bars for every symbol of the spec."""

    @staticmethod
    def run(client: Client, run_id: str, cfg: Config, spec: Spec) -> str:
        """Collect each symbol and return 'bars=<total rows>'. Alpaca keys come from the env."""
        key = DB.require_env(cfg.env["alpaca_key"])
        secret = DB.require_env(cfg.env["alpaca_secret"])
        count = 0
        for symbol in spec.symbols:
            bars = Bars(
                symbol,
                spec.feed,
                spec.bars,
                spec.timeframe,
                spec.schema,
                spec.delay_minutes,
            )
            # A backfill job fills the start of the year. Any other bar job continues after the last bar.
            fetch = bars.backfill if spec.kind == "backfill" else bars.collect
            count += fetch(client, run_id, key, secret)
        return f"bars={count}"
