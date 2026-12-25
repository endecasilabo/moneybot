import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

import duckdb
from fastapi import HTTPException
from google.api_core.exceptions import Forbidden
from google.auth.exceptions import RefreshError

from src import app as dash


class TestApp(unittest.TestCase):
    def test_health(self):
        self.assertEqual(dash.health(), {"ok": True})

    def test_me_strips_iap_prefix(self):
        self.assertEqual(dash.me("accounts.google.com:a@b.com"), {"email": "a@b.com"})
        self.assertEqual(dash.me(None), {"email": ""})

    def test_missing_bq_config_names_the_variable(self):
        dash._bq.cache_clear()
        with mock.patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(HTTPException) as ctx:
                dash._bq()
        self.assertEqual(ctx.exception.status_code, 500)
        self.assertEqual(ctx.exception.detail, "GCP_PROJECT_ID is not set")

    def test_runs_returns_rows_newest_first(self):
        client = mock.Mock()
        client.query.return_value.result.return_value = iter(
            [
                {
                    "job": "daily_bar",
                    "status": "ok",
                    "detail": "bars=3",
                    "started_at": "t1",
                    "finished_at": None,
                }
            ]
        )
        with mock.patch.object(dash, "_bq", return_value=client):
            self.assertEqual(dash.runs(limit=5)[0]["job"], "daily_bar")
        (sql,) = client.query.call_args.args
        self.assertIn("ORDER BY started_at DESC LIMIT @limit", sql)

    def test_runs_reports_missing_permission_as_502(self):
        client = mock.Mock()
        client.query.side_effect = Forbidden("no access to external.ext_run")
        with mock.patch.object(dash, "_bq", return_value=client):
            with self.assertRaises(HTTPException) as ctx:
                dash.runs()
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("no access", ctx.exception.detail)

    def test_runs_reports_expired_credentials_as_502(self):
        client = mock.Mock()
        client.query.side_effect = RefreshError("Reauthentication is needed")
        with mock.patch.object(dash, "_bq", return_value=client):
            with self.assertRaises(HTTPException) as ctx:
                dash.runs()
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertIn("Reauthentication", ctx.exception.detail)

    def test_run_sql_returns_columns_and_rows(self):
        client = mock.Mock()
        result = mock.MagicMock()
        field = mock.Mock()
        field.name = "n"
        result.schema = [field]
        result.__iter__.return_value = iter([{"n": 42}])
        client.query.return_value.result.return_value = result
        with mock.patch.object(dash, "_bq", return_value=client):
            out = dash.run_sql(dash.SqlRequest(sql="SELECT 42 AS n"))
        self.assertEqual(out, {"columns": ["n"], "rows": [{"n": 42}]})

    def test_run_sql_rejects_empty(self):
        with self.assertRaises(HTTPException) as ctx:
            dash.run_sql(dash.SqlRequest(sql="   "))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_schema_lists_datasets_and_tables(self):
        client = mock.Mock()
        ds = mock.Mock(dataset_id="external", reference="ref")
        t1, t2 = mock.Mock(table_id="ext_run"), mock.Mock(table_id="ext_bar")
        client.list_datasets.return_value = [ds]
        client.list_tables.return_value = [t1, t2]
        with mock.patch.object(dash, "_bq", return_value=client):
            self.assertEqual(dash.schema(), {"external": ["ext_bar", "ext_run"]})

    def test_run_ui_sql_queries_local_duckdb(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "dashboard.duckdb"
            with duckdb.connect(str(db)) as con:
                con.execute("CREATE SCHEMA mart")
                con.execute(
                    "CREATE TABLE mart.mart_tickers AS SELECT 'SPY' AS symbol, 'ETF' AS asset_type"
                )
            with mock.patch.dict(os.environ, {"DUCKDB_PATH": str(db)}):
                out = dash.run_ui_sql(
                    dash.SqlRequest(
                        sql="SELECT symbol, asset_type FROM mart.mart_tickers"
                    )
                )
        self.assertEqual(
            out,
            {
                "columns": ["symbol", "asset_type"],
                "rows": [{"symbol": "SPY", "asset_type": "ETF"}],
            },
        )

    def test_stale_duckdb_is_served_while_the_new_one_downloads(self):
        gate = threading.Event()

        def download(target):
            gate.wait(5)
            Path(target).write_text("new")

        blob = mock.Mock(generation=2)
        blob.download_to_filename.side_effect = download
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "dashboard.duckdb"
            local.write_text("old")
            with (
                mock.patch.dict(os.environ, {"UI_BUCKET": "b", "DUCKDB_PATH": ""}),
                mock.patch.object(dash, "_UI_DB_LOCAL", local),
                mock.patch.dict(
                    dash._ui_db_state, {"checked": float("-inf"), "generation": 1}
                ),
                mock.patch.object(dash.storage, "Client") as client,
            ):
                client.return_value.bucket.return_value.blob.return_value = blob
                self.assertEqual(dash._ui_db_path().read_text(), "old")
                gate.set()
                with dash._ui_db_lock:  # held until the refresh ends
                    self.assertEqual(local.read_text(), "new")

    def test_max_rows_is_not_capped_at_the_console_default(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "dashboard.duckdb"
            duckdb.connect(str(db)).close()
            with mock.patch.dict(os.environ, {"DUCKDB_PATH": str(db)}):
                req = dash.SqlRequest(sql="SELECT * FROM range(6000)", max_rows=20000)
                self.assertEqual(len(dash.run_ui_sql(req)["rows"]), 6000)

    def test_run_ui_sql_returns_full_daily_history(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "dashboard.duckdb"
            with duckdb.connect(str(db)) as con:
                con.execute(
                    "CREATE TABLE bars AS SELECT range AS time FROM range(3000)"
                )
            with mock.patch.dict(os.environ, {"DUCKDB_PATH": str(db)}):
                out = dash.run_ui_sql(
                    dash.SqlRequest(sql="SELECT time FROM bars ORDER BY time")
                )
        self.assertEqual(len(out["rows"]), 3000)
        self.assertEqual(out["rows"][-1], {"time": 2999})

    def test_run_ui_sql_cannot_read_server_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp) / "dashboard.duckdb"
            secret = Path(tmp) / "secret.txt"
            secret.write_text("hidden")
            duckdb.connect(str(db)).close()
            with mock.patch.dict(os.environ, {"DUCKDB_PATH": str(db)}):
                for sql in (
                    f"SELECT * FROM read_text('{secret}')",
                    f"SET enable_external_access=true; SELECT * FROM read_text('{secret}')",
                ):
                    with self.assertRaises(HTTPException) as ctx:
                        dash.run_ui_sql(dash.SqlRequest(sql=sql))
                    self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
