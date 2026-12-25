# Build context is services/data (set by the build workflow). config.yml and the dbt schema ship in the image.
# Allowlist: .dockerignore next to this file.
# Defaults to the local bedrock stage. CI passes the cached registry image instead.
# BuildKit resolves every FROM even with --target bedrock, so this cannot be empty.
ARG BEDROCK_IMAGE=bedrock

FROM python:3.12-slim AS bedrock

COPY --from=ghcr.io/astral-sh/uv:0.13.8 /uv /usr/local/bin/uv

WORKDIR /app

COPY requirements.txt .
RUN uv pip install --system --no-cache -r requirements.txt

FROM ${BEDROCK_IMAGE} AS app
COPY . .

# dbt packages (dbt_utils) are fetched at build, so the job never needs the network to start.
RUN GCP_PROJECT_ID=build dbt deps --project-dir dbt --profiles-dir dbt

# CI passes the commit sha. Local builds say "unknown". Last, so a new sha does not rebuild the COPY layer.
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}

ENTRYPOINT ["python", "/app/entrypoint.py"]
