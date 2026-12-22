"""The dbt job: runs `dbt deps`, then `dbt build`, on the project that ships in the image."""

import shutil
from pathlib import Path

from dbt.cli.main import dbtRunner

WORK = Path("/tmp/dbt/project")


class DbtJob:
    """Installs packages, then builds. Both run on a copy in /tmp: dbt writes packages and lock files into the project."""

    @staticmethod
    def run(project: Path) -> str:
        """Raises when deps or build fails, so the run row ends in status error."""
        shutil.rmtree(WORK, ignore_errors=True)
        shutil.copytree(project, WORK)
        project_flags = ["--project-dir", str(WORK), "--profiles-dir", str(WORK)]
        deps = dbtRunner().invoke(["deps", *project_flags])
        if not deps.success:
            raise RuntimeError(f"dbt deps failed: {deps.exception or 'see logs'}")
        build_flags = [
            "--target-path",
            "/tmp/dbt/target",
            "--log-path",
            "/tmp/dbt/logs",
        ]
        build = dbtRunner().invoke(
            [
                "build",
                "--target",
                "bigquery",
                "--exclude",
                "path:models/mart",
                *project_flags,
                *build_flags,
            ]
        )
        if not build.success:
            raise RuntimeError(
                f"dbt build failed: {build.exception or 'a model or test failed, see logs'}"
            )
        return "dbt=ok"
