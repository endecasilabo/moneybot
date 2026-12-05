"""Cloud Run starts this. PORT is set by the platform."""

import os

import uvicorn

if __name__ == "__main__":
    uvicorn.run("src.app:app", host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))
