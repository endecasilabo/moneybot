"""The dbt job: runs `dbt build` on the project that ships in the image."""

from pathlib import Path

from dbt.cli.main import dbtRunner


class DbtJob:
    """Runs dbt build. Target and logs go to /tmp because the image filesystem is not for writes."""

    @staticmethod
    def run(project: Path) -> str:
        """Build every model and test. Raises when dbt fails, so the run row ends in status error."""
        result = dbtRunner().invoke(
            [
                "build",
                "--project-dir",
                str(project),
                "--profiles-dir",
                str(project),
                "--target-path",
                "/tmp/dbt/target",
                "--log-path",
                "/tmp/dbt/logs",
            ]
        )
        if not result.success:
            raise RuntimeError(
                f"dbt build failed: {result.exception or 'a model or test failed, see logs'}"
            )
        return "dbt=ok"
