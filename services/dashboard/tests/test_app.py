import os
import tempfile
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
        self.assertEqual(ctx.exception.detail, "GCP_PROJECT is not set")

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


if __name__ == "__main__":
    unittest.main()
