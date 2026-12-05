"""Dashboard server: the built web app plus a tiny API. No data access yet.

IAP sits in front of Cloud Run, so every request here is already a signed-in, allowlisted user.
The email header is for display only.
"""

from pathlib import Path

from fastapi import FastAPI, Header
from fastapi.staticfiles import StaticFiles

STATIC = Path(__file__).resolve().parent.parent / "static"

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/api/health")
def health() -> dict:
    return {"ok": True}


@app.get("/api/me")
def me(x_goog_authenticated_user_email: str | None = Header(default=None)) -> dict:
    # IAP sends "accounts.google.com:user@example.com".
    email = (x_goog_authenticated_user_email or "").split(":")[-1]
    return {"email": email}


# Mounted last so /api/* wins. HashRouter in the web app means no SPA fallback is needed.
if STATIC.is_dir():
    app.mount("/", StaticFiles(directory=STATIC, html=True), name="web")
