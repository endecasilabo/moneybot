from datetime import UTC, datetime, timedelta
from decimal import Decimal
from pathlib import Path
from typing import Any
from uuid import uuid4
import os
import re

from google.cloud import bigquery
import yaml


class DB:
    """BigQuery helpers. Table and column names pass through ident() before they reach SQL."""

    _IDENT = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
    _BQ = {
        "uuid": "STRING",
        "string": "STRING",
        "timestamp": "TIMESTAMP",
        "numeric": "NUMERIC",
        "integer": "INT64",
        "boolean": "BOOL",
    }

    @staticmethod
    def require_env(name: str) -> str:
        """Return the env var value. Stop the process when it is missing or blank."""
        value = os.environ.get(name, "").strip()
        if not value:
            raise SystemExit(f"missing env {name}")
        return value

    @staticmethod
    def connect(env: dict[str, str]) -> bigquery.Client:
        """Open a client whose queries default to the configured dataset.

        env maps the roles project, dataset, and location to env var NAMES.
        """
        project = DB.require_env(env["project"])
        dataset = DB.require_env(env["dataset"])
        location = DB.require_env(env["location"])
        client = bigquery.Client(project=project, location=location)
        client.default_query_job_config = bigquery.QueryJobConfig(
            default_dataset=bigquery.DatasetReference(project, dataset),
        )
        return client

    @staticmethod
    def query(
        client: bigquery.Client,
        statement: str,
        params: list[bigquery.ScalarQueryParameter] | None = None,
    ) -> bigquery.table.RowIterator:
        """Run one statement and wait for it. Keeps the client's default dataset."""
        job_config = bigquery.QueryJobConfig(query_parameters=list(params or []))
        default = getattr(client, "default_query_job_config", None)
        if default is not None and default.default_dataset is not None:
            job_config.default_dataset = default.default_dataset
        return client.query(statement, job_config=job_config).result()

    @staticmethod
    def _p(name: str, kind: str, value: object) -> bigquery.ScalarQueryParameter:
        return bigquery.ScalarQueryParameter(name, kind, value)

    @staticmethod
    def start_run(client: bigquery.Client, job: str, table: str) -> str:
        """Insert a 'running' row and return its id.

        This is DML, not streaming, so finish_run can update the row right away.
        """
        run_id = str(uuid4())
        DB.query(
            client,
            f"""
            INSERT INTO {DB.ident(table)} (id, job, status, started_at)
            VALUES (@id, @job, 'running', CURRENT_TIMESTAMP())
            """,
            [DB._p("id", "STRING", run_id), DB._p("job", "STRING", job)],
        )
        return run_id

    @staticmethod
    def finish_run(
        client: bigquery.Client,
        run_id: str,
        status: str,
        detail: str | None,
        table: str,
    ) -> None:
        """Close the run row with status ok or error, a detail text, and the finish time."""
        DB.query(
            client,
            f"""
            UPDATE {DB.ident(table)}
            SET finished_at = CURRENT_TIMESTAMP(), status = @status, detail = @detail
            WHERE id = @id
            """,
            [
                DB._p("status", "STRING", status),
                DB._p("detail", "STRING", detail),
                DB._p("id", "STRING", run_id),
            ],
        )

    @staticmethod
    def ident(name: str) -> str:
        """Allow only plain names: letters, digits, underscore.

        A table or column name cannot be a query parameter, so this check blocks SQL injection.
        """
        if DB._IDENT.fullmatch(name) is None:
            raise RuntimeError(f"bad identifier {name}")
        return name

    @staticmethod
    def parse_schema(
        schema: str,
    ) -> list[dict[str, Any]]:
        """Read the column list of the first model in a dbt schema file."""
        raw = yaml.safe_load(Path(schema).read_text())
        models = raw.get("models") if isinstance(raw, dict) else None
        if not isinstance(models, list) or not models:
            raise RuntimeError(f"schema has no models: {schema}")
        columns = models[0].get("columns")
        if not isinstance(columns, list) or not columns:
            raise RuntimeError(f"schema has no columns: {schema}")
        return columns

    @staticmethod
    def aware(
        value: datetime,
    ) -> datetime:
        """Return value in UTC. A naive datetime is taken to be UTC already."""
        if value.tzinfo is None:
            return value.replace(tzinfo=UTC)
        return value.astimezone(UTC)

    @staticmethod
    def insert(
        client: bigquery.Client,
        table: str,
        columns: list[dict[str, Any]],
        rows: list[tuple[Any, ...]],
    ) -> None:
        """Append rows: load them into a scratch table, then INSERT SELECT into the target.

        Streaming refuses partitions older than 3650 days. Loading straight into the target would
        burn its daily partition-modification quota on a backfill, and DML does not count there.
        Each row is a tuple in column order. The INSERT is atomic: all rows land or none.
        Stops with an error on an unknown type, a wrong row width, or any row BigQuery rejects.
        """
        if not rows:
            return
        fields = []
        for column in columns:
            kind = str(column["data_type"])
            if kind not in DB._BQ:
                raise RuntimeError(f"unknown type {kind}")
            fields.append(
                bigquery.SchemaField(DB.ident(str(column["name"])), DB._BQ[kind])
            )
        encoded: list[dict[str, Any]] = []
        width = len(columns)
        for row in rows:
            if len(row) != width:
                raise RuntimeError("row width does not match columns")
            item: dict[str, Any] = {}
            for index, column in enumerate(columns):
                value = row[index]
                if value is not None and str(column["data_type"]) == "uuid":
                    value = str(value)
                elif isinstance(value, Decimal):
                    # NUMERIC holds 9 decimal places.
                    value = format(round(value, 9), "f")
                elif isinstance(value, datetime):
                    value = value.isoformat()
                item[str(column["name"])] = value
            encoded.append(item)
        target = DB._table(client, table)
        scratch = bigquery.Table(f"{target}_load_{uuid4().hex}", schema=fields)
        # Cleans up after a killed job, which never reaches the finally below.
        scratch.expires = datetime.now(UTC) + timedelta(days=1)
        client.create_table(scratch)
        try:
            client.load_table_from_json(
                encoded,
                scratch.reference,
                job_config=bigquery.LoadJobConfig(schema=fields),
            ).result()
            names = ", ".join(f"`{field.name}`" for field in fields)
            DB.query(
                client,
                f"INSERT INTO `{target}` ({names}) "
                f"SELECT {names} FROM `{target.rsplit('.', 1)[0]}.{scratch.table_id}`",
            )
        finally:
            client.delete_table(scratch.reference, not_found_ok=True)

    @staticmethod
    def latest(
        client: bigquery.Client,
        table: str,
        column: str,
        where: dict[str, Any] | None = None,
    ) -> datetime | None:
        """Max of one column, filtered by equality on string columns.

        Returns None when no row matches. Values are query parameters, names go through ident().
        """
        return DB._bound(client, table, column, where, "max")

    @staticmethod
    def earliest(
        client: bigquery.Client,
        table: str,
        column: str,
        where: dict[str, Any] | None = None,
    ) -> datetime | None:
        """Min of one column. Same filters and None rule as latest."""
        return DB._bound(client, table, column, where, "min")

    @staticmethod
    def _bound(
        client: bigquery.Client,
        table: str,
        column: str,
        where: dict[str, Any] | None,
        func: str,
    ) -> datetime | None:
        """Shared body of latest and earliest. func picks the SQL aggregate and the column alias."""
        alias = {"max": "latest", "min": "earliest"}[func]
        filters = where or {}
        statement = (
            f"SELECT {func}({DB.ident(column)}) AS {alias} FROM {DB.ident(table)}"
        )
        params: list[bigquery.ScalarQueryParameter] = []
        if filters:
            parts: list[str] = []
            for name, value in filters.items():
                if not isinstance(value, str):
                    raise RuntimeError(f"filter {name} must be a string")
                key = DB.ident(name)
                parts.append(f"{key} = @{key}")
                params.append(bigquery.ScalarQueryParameter(key, "STRING", value))
            statement += " WHERE " + " AND ".join(parts)
        rows = list(DB.query(client, statement, params))
        if not rows or rows[0][0] is None:
            return None
        return rows[0][0]

    @staticmethod
    def bounds(
        client: bigquery.Client,
        table: str,
        column: str,
        where: dict[str, Any] | None,
        func: str,
    ) -> dict[str, datetime]:
        """Min or max of one column per symbol, in one query."""
        if func not in ("min", "max"):
            raise RuntimeError(f"bad aggregate {func}")
        filters = where or {}
        statement = f"SELECT symbol, {func}({DB.ident(column)}) FROM {DB.ident(table)}"
        params: list[bigquery.ScalarQueryParameter] = []
        if filters:
            parts: list[str] = []
            for name, value in filters.items():
                if not isinstance(value, str):
                    raise RuntimeError(f"filter {name} must be a string")
                key = DB.ident(name)
                parts.append(f"{key} = @{key}")
                params.append(bigquery.ScalarQueryParameter(key, "STRING", value))
            statement += " WHERE " + " AND ".join(parts)
        statement += " GROUP BY symbol"
        return {
            str(row[0]): row[1]
            for row in DB.query(client, statement, params)
            if row[0] is not None and row[1] is not None
        }

    @staticmethod
    def _table(client: bigquery.Client, table: str) -> str:
        """Full table id (project.dataset.table) from the client's default dataset."""
        default = getattr(client, "default_query_job_config", None)
        dataset = None if default is None else default.default_dataset
        if dataset is None:
            raise RuntimeError("missing default dataset")
        return f"{dataset.project}.{dataset.dataset_id}.{DB.ident(table)}"
