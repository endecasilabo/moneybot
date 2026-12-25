"""Builds the UI-only DuckDB file via dbt's duckdb target and uploads it to GCS."""

import itertools
import json
import os
import shutil
import subprocess
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pyarrow as pa
import pyarrow.parquet as pq
from google.cloud import storage
from google.cloud.bigquery import Client
from google.cloud.bigquery_storage import BigQueryReadClient

from src.db import DB
from src.strategy import replay

WORK = Path("/tmp/dbt/ui_project")
STAGE = Path("/tmp/dbt/stage")
OUT = Path("/tmp/dbt/dashboard.duckdb")
BLOB_NAME = "dashboard.duckdb"
DUCK_DIR = Path(__file__).resolve().parents[1] / "duck"

SIGNAL_BARS_SQL = """
SELECT symbol, UNIX_SECONDS(ts) AS time, bar_date, CAST(close AS FLOAT64) AS close
FROM intermediate.int_candlesticks
WHERE timeframe = '1D'
ORDER BY symbol, ts
"""
SIGNAL_SCHEMA = pa.schema(
    [
        ("symbol", pa.string()),
        ("time", pa.int64()),
        ("bar_date", pa.date32()),
        ("action", pa.string()),
        ("price", pa.float64()),
        ("sma_trend", pa.float64()),
        ("sma_trend_prev", pa.float64()),
        ("sma_exit", pa.float64()),
        ("reason", pa.string()),
    ]
)


class DuckJob:
    """Stages every .sql file in duck/ from BigQuery to Parquet, builds DuckDB via dbt, and uploads to GCS."""

    @staticmethod
    def run(client: Client, project: Path) -> str:
        bucket_name = DB.require_env("UI_BUCKET")
        sql_files = sorted(DUCK_DIR.glob("*.sql"))
        if not sql_files:
            raise RuntimeError(f"no .sql files found in {DUCK_DIR}")

        shutil.rmtree(STAGE, ignore_errors=True)
        STAGE.mkdir(parents=True, exist_ok=True)
        reader = BigQueryReadClient()
        for path in sql_files:
            rows = DB.query(client, path.read_text())
            out = STAGE / f"{path.stem}.parquet"
            if not rows.total_rows:
                pq.write_table(rows.to_arrow(create_bqstorage_client=False), out)
                continue
            # Streamed: the candlesticks do not fit in memory at once.
            writer = None
            for batch in rows.to_arrow_iterable(bqstorage_client=reader):
                writer = writer or pq.ParquetWriter(out, batch.schema)
                writer.write_batch(batch)
            writer.close()
        DuckJob._stage_signals(client)

        shutil.rmtree(WORK, ignore_errors=True)
        shutil.copytree(project, WORK)
        OUT.unlink(missing_ok=True)
        Path(f"{OUT}.wal").unlink(missing_ok=True)

        # Its own process: dbtRunner keeps the file open here, and the tables stay in the .wal file.
        project_flags = ["--project-dir", str(WORK), "--profiles-dir", str(WORK)]
        build = subprocess.run(
            [
                sys.executable,
                "-m",
                "dbt.cli.main",
                "build",
                "--target",
                "duckdb",
                "--select",
                "path:models/mart",
                "--vars",
                json.dumps({"stage_dir": str(STAGE)}),
                *project_flags,
                "--target-path",
                "/tmp/dbt/ui_target",
                "--log-path",
                "/tmp/dbt/ui_logs",
            ],
            env={**os.environ, "DUCKDB_PATH": str(OUT)},
            check=False,
        )
        if build.returncode != 0:
            raise RuntimeError("dbt duckdb build failed, see logs")
        if Path(f"{OUT}.wal").exists():
            raise RuntimeError("duckdb file is incomplete: a .wal file is left")

        storage.Client().bucket(bucket_name).blob(BLOB_NAME).upload_from_filename(
            str(OUT)
        )
        size_kb = OUT.stat().st_size // 1024
        return f"duck={size_kb}KB"

    @staticmethod
    def _stage_signals(client: Client) -> None:
        """Replay the rules over all stored daily bars and write signals.parquet."""
        bars = DB.query(client, SIGNAL_BARS_SQL).to_arrow().to_pylist()
        today = datetime.now(ZoneInfo("America/New_York")).date()
        rows = [
            {"symbol": symbol, **signal}
            for symbol, group in itertools.groupby(bars, key=lambda b: b["symbol"])
            for signal in replay(list(group), today)
        ]
        # Explicit schema, so a run with no signals still writes every column.
        pq.write_table(
            pa.Table.from_pylist(rows, schema=SIGNAL_SCHEMA), STAGE / "signals.parquet"
        )
