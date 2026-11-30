"""The dbt job: runs `dbt build` on the project that ships in the image."""

import shutil
from pathlib import Path

from dbt.cli.main import dbtRunner

WORK = Path("/tmp/dbt/project")


class DbtJob:
    """Runs the build on a copy in /tmp, so dbt never writes into the image."""

    @staticmethod
    def run(project: Path) -> str:
        """Raises when the build fails, so the run row ends in status error."""
        shutil.rmtree(WORK, ignore_errors=True)
        shutil.copytree(project, WORK)
        project_flags = ["--project-dir", str(WORK), "--profiles-dir", str(WORK)]
        build_flags = [
            "--target-path",
            "/tmp/dbt/target",
            "--log-path",
            "/tmp/dbt/logs",
        ]
        build = dbtRunner().invoke(["build", *project_flags, *build_flags])
        if not build.success:
            raise RuntimeError(
                f"dbt build failed: {build.exception or 'a model or test failed, see logs'}"
            )
        return "dbt=ok"
