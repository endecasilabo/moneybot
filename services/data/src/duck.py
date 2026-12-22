"""Builds the UI-only DuckDB file via dbt's duckdb target and uploads it to GCS."""

import json
import os
import shutil
from pathlib import Path

import pyarrow.parquet as pq
from dbt.cli.main import dbtRunner
from google.cloud import storage
from google.cloud.bigquery import Client

from src.db import DB

WORK = Path("/tmp/dbt/ui_project")
STAGE = Path("/tmp/dbt/stage")
OUT = Path("/tmp/dbt/dashboard.duckdb")
BLOB_NAME = "dashboard.duckdb"
DUCK_DIR = Path(__file__).resolve().parents[1] / "duck"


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
        for path in sql_files:
            table = DB.query(client, path.read_text()).to_arrow()
            pq.write_table(table, STAGE / f"{path.stem}.parquet")

        shutil.rmtree(WORK, ignore_errors=True)
        shutil.copytree(project, WORK)
        if OUT.exists():
            OUT.unlink()

        os.environ["DUCKDB_PATH"] = str(OUT)
        project_flags = ["--project-dir", str(WORK), "--profiles-dir", str(WORK)]
        build = dbtRunner().invoke(
            [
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
            ]
        )
        if not build.success:
            raise RuntimeError(
                f"dbt duckdb build failed: {build.exception or 'a mart model or test failed'}"
            )

        storage.Client().bucket(bucket_name).blob(BLOB_NAME).upload_from_filename(
            str(OUT)
        )
        size_kb = OUT.stat().st_size // 1024
        return f"duck={size_kb}KB"
