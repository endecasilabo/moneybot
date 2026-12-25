"""Dashboard server: the built web app plus a tiny API. Reads BigQuery, never writes.

IAP sits in front of Cloud Run, so every request here is already a signed-in, allowlisted user.
The email header is for display only.

BigQuery config comes from env, the same names the data jobs use: GCP_PROJECT_ID, BQ_LOCATION.
On Cloud Run the client uses the moneybot-dashboard service account. Locally it uses
`gcloud auth application-default login`.
"""

import os
import threading
import time
from contextlib import asynccontextmanager
from functools import lru_cache
from pathlib import Path

import duckdb
from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from fastapi.staticfiles import StaticFiles
from google.api_core.exceptions import GoogleAPICallError, NotFound
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery, storage
from pydantic import BaseModel, Field

STATIC = Path(__file__).resolve().parent.parent / "static"


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    # Fetch the DuckDB file before the first visitor. Without it the UI falls back to BigQuery.
    try:
        await run_in_threadpool(_ui_db_path)
    except Exception as e:
        print(f"duckdb warm-up skipped: {e}")
    yield


app = FastAPI(lifespan=_lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def _env(name: str) -> str:
    # Missing config is a 500 that names the variable, not a bare KeyError traceback.
    value = os.environ.get(name, "").strip()
    if not value:
        raise HTTPException(500, f"{name} is not set")
    return value


@lru_cache
def _bq() -> bigquery.Client:
    """One client for the process. Queries default to the external dataset."""
    project = _env("GCP_PROJECT_ID")
    client = bigquery.Client(project=project, location=_env("BQ_LOCATION"))
    client.default_query_job_config = bigquery.QueryJobConfig(
        default_dataset=bigquery.DatasetReference(project, "external"),
    )
    return client


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}


@app.get("/api/me")
def me(x_goog_authenticated_user_email: str | None = Header(default=None)) -> dict:
    # IAP sends "accounts.google.com:user@example.com".
    email = (x_goog_authenticated_user_email or "").split(":")[-1]
    return {"email": email}


@app.get("/api/runs")
def runs(limit: int = Query(default=50, ge=1, le=500)) -> list[dict]:
    # Latest rows of external.ext_run, newest first. Behind IAP, so the error text is safe to show.
    job_config = bigquery.QueryJobConfig(
        query_parameters=[bigquery.ScalarQueryParameter("limit", "INT64", limit)],
    )
    sql = "SELECT job, status, detail, started_at, finished_at FROM ext_run ORDER BY started_at DESC LIMIT @limit"
    try:
        rows = _bq().query(sql, job_config=job_config).result()
        return [dict(row.items()) for row in rows]
    except (
        GoogleAPICallError,
        GoogleAuthError,
    ) as e:  # GoogleAuthError: no ADC, or expired ADC (RefreshError)
        raise HTTPException(502, str(e)) from e


@app.get("/api/schema")
def schema() -> dict[str, list[str]]:
    # Datasets and tables visible to this account, for the SQL schema tree.
    try:
        client = _bq()
        out: dict[str, list[str]] = {}
        for ds in client.list_datasets():
            try:
                tables = sorted(t.table_id for t in client.list_tables(ds.reference))
            except GoogleAPICallError:
                tables = []
            out[ds.dataset_id] = tables
        return dict(sorted(out.items()))
    except (GoogleAPICallError, GoogleAuthError) as e:
        raise HTTPException(502, str(e)) from e


class SqlRequest(BaseModel):
    sql: str
    # The SQL console keeps the default (5000 holds ~20y of daily bars). UI panels can request up to 20000.
    max_rows: int = Field(default=5000, ge=1, le=20000)


# ponytail: process-local TTL cache (max 200 queries, 5m TTL); upgrade to Redis if multi-replica matters.
_SQL_CACHE_TTL = 300.0
_SQL_CACHE_MAX = 200
_sql_cache: dict[tuple[str, int], tuple[float, dict]] = {}


@app.post("/api/sql")
def run_sql(req: SqlRequest) -> dict:
    # Read-only by IAM (moneybot-dashboard only has dataViewer). Cap rows and bytes billed.
    query = req.sql.strip()
    if not query:
        raise HTTPException(400, "sql is empty")
    now = time.monotonic()
    key = (query, req.max_rows)
    hit = _sql_cache.get(key)
    if hit and now - hit[0] < _SQL_CACHE_TTL:
        return hit[1]
    job_config = bigquery.QueryJobConfig(maximum_bytes_billed=100 * 1024 * 1024)
    try:
        result = (
            _bq().query(query, job_config=job_config).result(max_results=req.max_rows)
        )
        columns = [field.name for field in result.schema]
        rows = [dict(row.items()) for row in result]
        payload = {"columns": columns, "rows": rows}
        if len(_sql_cache) >= _SQL_CACHE_MAX:
            _sql_cache.pop(next(iter(_sql_cache)))
        _sql_cache[key] = (now, payload)
        return payload
    except (GoogleAPICallError, GoogleAuthError) as e:
        raise HTTPException(502, str(e)) from e


# Process-local DuckDB file. Every 60s a request triggers a check for a newer GCS generation.
# The check and the download run in a thread, so requests keep reading the old file meanwhile.
_UI_DB_LOCAL = Path("/tmp/dashboard.duckdb")
_UI_DB_TTL = 60.0
_ui_db_lock = threading.Lock()
_ui_db_state: dict[str, object] = {"checked": 0.0, "generation": None}


def _ui_db_sync(bucket_name: str) -> None:
    """Download the file when GCS has a newer one. The caller holds _ui_db_lock."""
    _ui_db_state["checked"] = time.monotonic()
    blob = storage.Client().bucket(bucket_name).blob("dashboard.duckdb")
    blob.reload()
    if blob.generation == _ui_db_state["generation"] and _UI_DB_LOCAL.is_file():
        return
    tmp = _UI_DB_LOCAL.with_suffix(".tmp")
    blob.download_to_filename(str(tmp))
    os.replace(tmp, _UI_DB_LOCAL)
    _ui_db_state["generation"] = blob.generation


def _ui_db_refresh(bucket_name: str) -> None:
    """Background sync. A failure keeps the old file, and the next check tries again."""
    try:
        _ui_db_sync(bucket_name)
    except Exception as e:
        print(f"duckdb refresh failed: {e}")
    finally:
        _ui_db_lock.release()


def _ui_db_path() -> Path:
    override = os.environ.get("DUCKDB_PATH", "").strip()
    if override:
        path = Path(override)
        if not path.is_file():
            raise HTTPException(503, f"duckdb not found at {path}")
        return path
    bucket_name = os.environ.get("UI_BUCKET", "").strip()
    if not bucket_name:
        raise HTTPException(503, "UI_BUCKET is not set")
    if not _UI_DB_LOCAL.is_file():
        with _ui_db_lock:
            if not _UI_DB_LOCAL.is_file():
                try:
                    _ui_db_sync(bucket_name)
                except NotFound as e:
                    raise HTTPException(503, "dashboard.duckdb not built yet") from e
                except (GoogleAPICallError, GoogleAuthError) as e:
                    raise HTTPException(502, str(e)) from e
        return _UI_DB_LOCAL
    stale = time.monotonic() - float(_ui_db_state["checked"]) >= _UI_DB_TTL
    if stale and _ui_db_lock.acquire(blocking=False):
        threading.Thread(
            target=_ui_db_refresh, args=(bucket_name,), daemon=True
        ).start()
    return _UI_DB_LOCAL


@app.post("/api/ui/sql")
def run_ui_sql(req: SqlRequest) -> dict:
    """Read-only DuckDB query for fast UI panels (tickers, candlesticks, health)."""
    query = req.sql.strip()
    if not query:
        raise HTTPException(400, "sql is empty")
    path = _ui_db_path()
    try:
        # read_only alone still lets SQL read server files (read_text, read_csv, ATTACH).
        with duckdb.connect(
            str(path), read_only=True, config={"enable_external_access": "false"}
        ) as con:
            cur = con.execute(query)
            columns = [desc[0] for desc in (cur.description or [])]
            raw_rows = cur.fetchmany(req.max_rows)
        rows = [dict(zip(columns, row)) for row in raw_rows]
        return {"columns": columns, "rows": rows}
    except duckdb.Error as e:
        raise HTTPException(400, str(e)) from e


# Mounted last so /api/* wins. HashRouter in the web app means no SPA fallback is needed.
if STATIC.is_dir():
    app.mount("/", StaticFiles(directory=STATIC, html=True), name="web")
