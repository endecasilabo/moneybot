from pathlib import Path
from unittest.mock import MagicMock, patch
import tempfile
import unittest

from src import dbt_job


class TestDbtJob(unittest.TestCase):
    def test_deps_runs_before_build_on_a_copy(self) -> None:
        calls: list[str] = []

        def invoke(args: list[str]) -> MagicMock:
            calls.append(args[0])
            return MagicMock(success=True, exception=None)

        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "dbt_project.yml").write_text("name: moneybot\n")
            with patch.object(dbt_job, "dbtRunner") as runner:
                runner.return_value.invoke.side_effect = invoke
                self.assertEqual(dbt_job.DbtJob.run(project), "dbt=ok")
        self.assertEqual(calls, ["deps", "build"])
        self.assertTrue((dbt_job.WORK / "dbt_project.yml").is_file())


if __name__ == "__main__":
    unittest.main()
