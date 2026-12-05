# Build context is services/dashboard (set by the build workflow). Allowlist: .dockerignore next to this file.
# Defaults to the local bedrock stage. CI passes the cached registry image instead.
# BuildKit resolves every FROM even with --target bedrock, so this cannot be empty.
ARG BEDROCK_IMAGE=bedrock

# Horizon UI is a Create React App project (react-scripts 5). Keep Node on a version CRA 5 builds on.
FROM node:18-slim AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ .
RUN npm run build

FROM python:3.12-slim AS bedrock

COPY --from=ghcr.io/astral-sh/uv:0.13.8 /uv /usr/local/bin/uv

WORKDIR /app

COPY requirements.txt .
RUN uv pip install --system --no-cache -r requirements.txt

FROM ${BEDROCK_IMAGE} AS app
COPY entrypoint.py .
COPY src ./src
COPY --from=web /web/build ./static

# CI passes the commit sha. Local builds say "unknown". Last, so a new sha does not rebuild the COPY layers.
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}

ENTRYPOINT ["python", "/app/entrypoint.py"]
