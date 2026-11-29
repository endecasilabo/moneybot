"""Image entrypoint. Usage: python /app/entrypoint.py <run>"""

import sys

from src.jobs import Job

if __name__ == "__main__":
    name = sys.argv[1] if len(sys.argv) == 2 else ""
    if not name:
        raise SystemExit("usage: entrypoint.py <run>")
    Job.run(name)
