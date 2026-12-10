"""Dashboard server: the built web app plus a tiny API. Reads BigQuery, never writes.

IAP sits in front of Cloud Run, so every request here is already a signed-in, allowlisted user.
The email header is for display only.

BigQuery config comes from env, the same names the data jobs use: GCP_PROJECT, BQ_DATASET, BQ_LOCATION.
On Cloud Run the client uses the moneybot-dashboard service account. Locally it uses
`gcloud auth application-default login`.
"""

import os
import time
from functools import lru_cache
from pathlib import Path

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.staticfiles import StaticFiles
from google.api_core.exceptions import GoogleAPICallError
from google.auth.exceptions import GoogleAuthError
from google.cloud import bigquery
from pydantic import BaseModel

STATIC = Path(__file__).resolve().parent.parent / "static"

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


def _env(name: str) -> str:
    # Missing config is a 500 that names the variable, not a bare KeyError traceback.
    value = os.environ.get(name, "").strip()
    if not value:
        raise HTTPException(500, f"{name} is not set")
    return value


@lru_cache
def _bq() -> bigquery.Client:
    """One client for the process. Queries default to the BQ_DATASET dataset."""
    project, dataset = _env("GCP_PROJECT"), _env("BQ_DATASET")
    client = bigquery.Client(project=project, location=_env("BQ_LOCATION"))
    client.default_query_job_config = bigquery.QueryJobConfig(
        default_dataset=bigquery.DatasetReference(project, dataset),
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


# ponytail: process-local TTL cache (max 200 queries, 5m TTL); upgrade to Redis if multi-replica matters.
_SQL_CACHE_TTL = 300.0
_SQL_CACHE_MAX = 200
_sql_cache: dict[str, tuple[float, dict]] = {}


@app.post("/api/sql")
def run_sql(req: SqlRequest) -> dict:
    # Read-only by IAM (moneybot-dashboard only has dataViewer). Cap rows and bytes billed.
    query = req.sql.strip()
    if not query:
        raise HTTPException(400, "sql is empty")
    now = time.monotonic()
    hit = _sql_cache.get(query)
    if hit and now - hit[0] < _SQL_CACHE_TTL:
        return hit[1]
    job_config = bigquery.QueryJobConfig(maximum_bytes_billed=100 * 1024 * 1024)
    try:
        result = _bq().query(query, job_config=job_config).result(max_results=2500)
        columns = [field.name for field in result.schema]
        rows = [dict(row.items()) for row in result]
        payload = {"columns": columns, "rows": rows}
        if len(_sql_cache) >= _SQL_CACHE_MAX:
            _sql_cache.pop(next(iter(_sql_cache)))
        _sql_cache[query] = (now, payload)
        return payload
    except (GoogleAPICallError, GoogleAuthError) as e:
        raise HTTPException(502, str(e)) from e


# Mounted last so /api/* wins. HashRouter in the web app means no SPA fallback is needed.
if STATIC.is_dir():
    app.mount("/", StaticFiles(directory=STATIC, html=True), name="web")
