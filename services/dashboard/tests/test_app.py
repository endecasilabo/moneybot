import os
import unittest
from unittest import mock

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


if __name__ == "__main__":
    unittest.main()
