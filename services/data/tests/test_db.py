from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import MagicMock, patch
from uuid import UUID, uuid4
import os
import unittest

from google.cloud import bigquery

from src.db import DB

COLUMNS = [
    {"name": "id", "data_type": "uuid"},
    {"name": "symbol", "data_type": "string"},
    {"name": "close", "data_type": "numeric"},
]


def fake_client() -> MagicMock:
    """A client with a default dataset that records its calls. No network."""
    dataset = SimpleNamespace(project="p", dataset_id="d")
    client = MagicMock()
    client.default_query_job_config = bigquery.QueryJobConfig(
        default_dataset=bigquery.DatasetReference(dataset.project, dataset.dataset_id)
    )
    return client


class TestIdent(unittest.TestCase):
    def test_accepts_plain_names(self) -> None:
        for name in ("ext_bar", "_x", "A1"):
            self.assertEqual(DB.ident(name), name)

    def test_rejects_anything_else(self) -> None:
        for name in ("", "1a", "a-b", "a b", "x; drop table t", "a.b", "a\n"):
            with self.assertRaises(RuntimeError, msg=repr(name)):
                DB.ident(name)


class TestAware(unittest.TestCase):
    def test_naive_is_taken_as_utc(self) -> None:
        self.assertEqual(
            DB.aware(datetime(2026, 1, 1)), datetime(2026, 1, 1, tzinfo=UTC)
        )

    def test_other_zone_is_converted(self) -> None:
        local = datetime(2026, 1, 1, 12, tzinfo=timezone(timedelta(hours=-5)))
        self.assertEqual(DB.aware(local), datetime(2026, 1, 1, 17, tzinfo=UTC))


class TestRequireEnv(unittest.TestCase):
    def test_returns_stripped_value(self) -> None:
        with patch.dict(os.environ, {"X_TEST": "  v  "}):
            self.assertEqual(DB.require_env("X_TEST"), "v")

    def test_missing_or_blank_stops_the_process(self) -> None:
        with patch.dict(os.environ, {"X_BLANK": "   "}):
            os.environ.pop("X_MISSING", None)
            for name in ("X_BLANK", "X_MISSING"):
                with self.assertRaisesRegex(SystemExit, f"missing env {name}"):
                    DB.require_env(name)


class TestParseSchema(unittest.TestCase):
    def read(self, text: str) -> list:
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "s.yml"
            path.write_text(text)
            return DB.parse_schema(str(path))

    def test_returns_columns_of_first_model(self) -> None:
        columns = self.read(
            "models:\n  - name: m\n    columns:\n      - name: a\n        data_type: string\n"
        )
        self.assertEqual(columns, [{"name": "a", "data_type": "string"}])

    def test_no_models_or_no_columns_is_an_error(self) -> None:
        for text in ("{}", "models: []", "models:\n  - name: m\n", "- 1"):
            with self.assertRaises(RuntimeError, msg=text):
                self.read(text)


class TestInsert(unittest.TestCase):
    def row(self) -> tuple:
        return (uuid4(), "SPY", 1)

    def test_empty_rows_send_nothing(self) -> None:
        client = fake_client()
        DB.insert(client, "t", COLUMNS, [])
        self.assertEqual(client.mock_calls, [])

    def test_loads_a_scratch_table_then_inserts_and_cleans_up(self) -> None:
        client = fake_client()
        DB.insert(client, "t", COLUMNS, [self.row() for _ in range(1201)])
        rows, scratch = client.load_table_from_json.call_args.args
        self.assertEqual(len(rows), 1201)
        self.assertRegex(str(scratch), r"^p\.d\.t_load_[0-9a-f]{32}$")
        self.assertEqual(
            client.query.call_args.args[0],
            "INSERT INTO `p.d.t` (`id`, `symbol`, `close`) "
            f"SELECT `id`, `symbol`, `close` FROM `{scratch}`",
        )
        client.delete_table.assert_called_once_with(scratch, not_found_ok=True)
        self.assertIsNotNone(client.create_table.call_args.args[0].expires)

    def test_values_are_sent_as_json_types(self) -> None:
        client = fake_client()
        value = uuid4()
        columns = [*COLUMNS, {"name": "ts", "data_type": "timestamp"}]
        ts = datetime(2016, 1, 4, 5, tzinfo=UTC)
        DB.insert(client, "t", columns, [(value, "SPY", Decimal("1.12345678949"), ts)])
        self.assertEqual(
            client.load_table_from_json.call_args.args[0],
            [
                {
                    "id": str(value),
                    "symbol": "SPY",
                    "close": "1.123456789",
                    "ts": "2016-01-04T05:00:00+00:00",
                }
            ],
        )

    def test_bad_input_is_an_error(self) -> None:
        client = fake_client()
        with self.assertRaisesRegex(RuntimeError, "row width"):
            DB.insert(client, "t", COLUMNS, [(uuid4(), "SPY")])
        with self.assertRaisesRegex(RuntimeError, "unknown type"):
            DB.insert(client, "t", [{"name": "a", "data_type": "blob"}], [(1,)])
        with self.assertRaisesRegex(RuntimeError, "bad identifier"):
            DB.insert(client, "t", [{"name": "a b", "data_type": "string"}], [("x",)])
        with self.assertRaisesRegex(RuntimeError, "bad identifier"):
            DB.insert(client, "t; drop", COLUMNS, [self.row()])
        self.assertEqual(client.mock_calls, [])

    def test_failed_load_inserts_nothing_and_cleans_up(self) -> None:
        client = fake_client()
        client.load_table_from_json.return_value.result.side_effect = RuntimeError(
            "bad"
        )
        with self.assertRaisesRegex(RuntimeError, "bad"):
            DB.insert(client, "t", COLUMNS, [self.row()])
        client.query.assert_not_called()
        client.delete_table.assert_called_once()

    def test_missing_default_dataset_is_an_error(self) -> None:
        client = SimpleNamespace(default_query_job_config=None)
        with self.assertRaisesRegex(RuntimeError, "missing default dataset"):
            DB.insert(client, "t", COLUMNS, [self.row()])


class TestLatest(unittest.TestCase):
    def run_latest(self, rows: list, **kwargs: object) -> tuple:
        with patch.object(DB, "query", return_value=rows) as query:
            result = DB.latest(object(), "ext_bar", "ts", **kwargs)
        return result, query.call_args.args[1], query.call_args.args[2]

    def test_no_filter(self) -> None:
        value = datetime(2026, 1, 1, tzinfo=UTC)
        result, statement, params = self.run_latest([(value,)])
        self.assertEqual(result, value)
        self.assertEqual(statement, "SELECT max(ts) AS latest FROM ext_bar")
        self.assertEqual(params, [])

    def test_filters_become_query_parameters(self) -> None:
        _, statement, params = self.run_latest(
            [(None,)], where={"symbol": "SPY", "feed": "sip"}
        )
        self.assertTrue(statement.endswith("WHERE symbol = @symbol AND feed = @feed"))
        self.assertEqual(
            [(p.name, p.value) for p in params], [("symbol", "SPY"), ("feed", "sip")]
        )

    def test_no_row_or_null_max_is_none(self) -> None:
        self.assertIsNone(self.run_latest([])[0])
        self.assertIsNone(self.run_latest([(None,)])[0])

    def test_earliest_takes_the_min(self) -> None:
        with patch.object(DB, "query", return_value=[(None,)]) as query:
            self.assertIsNone(DB.earliest(object(), "ext_bar", "ts"))
        self.assertEqual(
            query.call_args.args[1], "SELECT min(ts) AS earliest FROM ext_bar"
        )

    def test_bad_input_is_an_error(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "must be a string"):
            DB.latest(object(), "ext_bar", "ts", {"symbol": 1})
        with self.assertRaisesRegex(RuntimeError, "bad identifier"):
            DB.latest(object(), "ext_bar", "ts; drop", None)
        with self.assertRaisesRegex(RuntimeError, "bad identifier"):
            DB.latest(object(), "ext_bar", "ts", {"a b": "x"})


class TestRuns(unittest.TestCase):
    def test_start_run_inserts_a_running_row_and_returns_its_id(self) -> None:
        with patch.object(DB, "query") as query:
            run_id = DB.start_run(object(), "hourly_bar", "ext_run")
        UUID(run_id)
        statement, params = query.call_args.args[1], query.call_args.args[2]
        self.assertIn("INSERT INTO ext_run", statement)
        self.assertIn("'running'", statement)
        self.assertEqual(
            {p.name: p.value for p in params}, {"id": run_id, "job": "hourly_bar"}
        )

    def test_finish_run_updates_the_row(self) -> None:
        with patch.object(DB, "query") as query:
            DB.finish_run(object(), "abc", "ok", "bars=3", "ext_run")
        statement, params = query.call_args.args[1], query.call_args.args[2]
        self.assertIn("UPDATE ext_run", statement)
        self.assertEqual(
            {p.name: p.value for p in params},
            {"status": "ok", "detail": "bars=3", "id": "abc"},
        )

    def test_bad_table_name_never_reaches_bigquery(self) -> None:
        with patch.object(DB, "query") as query:
            with self.assertRaises(RuntimeError):
                DB.start_run(object(), "j", "ext_run; drop")
            with self.assertRaises(RuntimeError):
                DB.finish_run(object(), "abc", "ok", None, "x y")
        query.assert_not_called()


class TestQuery(unittest.TestCase):
    def test_keeps_the_default_dataset(self) -> None:
        client = MagicMock()
        client.default_query_job_config = bigquery.QueryJobConfig(
            default_dataset=bigquery.DatasetReference("p", "d"),
        )
        DB.query(
            client, "SELECT 1", [bigquery.ScalarQueryParameter("a", "STRING", "x")]
        )
        config = client.query.call_args.kwargs["job_config"]
        self.assertEqual(config.default_dataset.dataset_id, "d")
        self.assertEqual(len(config.query_parameters), 1)
        client.query.return_value.result.assert_called_once()


if __name__ == "__main__":
    unittest.main()
