# moneybot

> Live Alpaca bot for **SPY**. It follows the market-on-close pattern Iván Scherman described publicly. Nothing here runs on your laptop. GitHub Actions builds, migrates, and deploys it.

**Today it does not trade.** The only service is `data` (`snapshot` and `bars`). The rules below used to feed only a local backtest. The backtest was removed in `d15b751` and is still in git history. The rules are back for a read-only [signal replay](#signal-replay). A `trade` service has to come back before any order is sent.

The 491% from 2023 is the futures World Cup. Those models are not published. This repo is the close replica from the [Business Insider interview](https://www.businessinsider.com/stock-trading-strategy-quant-fund-manager-competition-champion-sp500-return-2024-9): Scherman says his fund does not trade it, and the near copy is the SPY ETF. Execution is option 1 from that note, a market-on-close order.

## Contents

- [Rules](#rules)
- [Services](#services)
- [Jobs](#jobs)
- [Dashboard](#dashboard)
- [Data](#data)
- [Deploy](#deploy)
- [Infrastructure](#infrastructure)

## Rules

These are the rules of `decide()` and of the removed trade job. The signal uses the last trade as today's close. The official close does not exist yet when the job decides. The auction can fill at a different price.

| Check | Action |
| --- | --- |
| Today's 200-day SMA is above yesterday's | Trend is on. The last trade counts as today's close |
| Third down day, and the last price is under yesterday's close | Buy `qty` shares with a `cls` order |
| Long, and the last price is above the 5-day SMA | Sell the whole position with a `cls` order |
| Anything else | Hold |

Also:

- No stop. Size is fixed (`qty`, default 1). If cash cannot cover `qty` times the last price, it does not buy. No margin. No fractions. Alpaca rejects a fractional `cls` order.
- One position. Already long means no buy. Flat means no sell.
- The same order is not sent twice. `client_order_id` is `scherman-spy-{buy|sell}-{date}`.
- The last trade must be under 5 minutes old, and the feed must be SIP. A stale trade or an IEX close aborts the run and sends nothing.

`mode` other than `live`, or `APCA_API_BASE_URL` containing `paper`, aborts the process.

### Signal replay

`services/data/src/strategy.py` holds `decide()` again, and the `ui_build` job replays it over the stored daily bars for all tickers into `mart.mart_signals`. The dashboard draws those as simulated buy and sell arrows on the daily chart. The replay skips today's bar and assumes a fill at the official close. It sends no orders.

## Services

There is no single app. Each runnable is a directory under `services/`, with its own entrypoint, requirements, `src` package, and `.dockerignore`. The dbt project lives in the service that owns it, at `services/data/dbt`.

| Service | Path | What it runs |
| --- | --- | --- |
| `data` | [`services/data`](services/data) | `snapshot` and `bars`. It does not trade |
| `dashboard` | [`services/dashboard`](services/dashboard) | Horizon UI (TypeScript) plus a tiny API. Cloud Run service behind IAP. See [Dashboard](#dashboard) |

`services/data/src` is the Python package. Imports stay `src.*`. CI runs a service's unit tests only when that service has `tests/test_*.py`.

The directory and code say `data`. Build passes that directory name to the image workflow. The Cloud Run jobs still say `collector` in [`infraestructure/`](infraestructure). Those names are unchanged here until the rename lands.

The image build context is the repo root. [`services/data/.dockerignore`](services/data/.dockerignore) allows only the service's `entrypoint.py`, `requirements.txt`, and `src/**/*.py`. The jobs also read `config/bot.yml` and `dbt/models/base/base_bar.yml` at runtime. Tests stay out of the image.

```bash
docker build -f services/data/Dockerfile .
```

## Jobs

The `data` service ships one image. Two Cloud Run jobs. Two Cloud Scheduler triggers in `America/New_York`.

| Job | Default cron | What it does |
| --- | --- | --- |
| `moneybot-snapshot` | `*/15 9-16 * * 1-5` | Reads the account, positions, and open orders. It does not decide and it does not trade |
| `moneybot-job-data-hourly` | `35 10-16 * * 1-5` | Stores split-adjusted 1-hour SIP bars for the configured symbol. It does not decide and it does not trade. A new symbol starts 90 days back. Later runs start after the last stored bar, so a missed run fills the gap |

The crons are Terraform variables.

The picture of GCP, and which file owns which resource, is in [Infrastructure](#infrastructure).

## Dashboard

`services/dashboard` is one Cloud Run service: the Horizon UI TypeScript build (`web/`, MIT, based on [horizon-ui/horizon-ui-chakra-ts](https://github.com/horizon-ui/horizon-ui-chakra-ts), see `web/LICENSE`) and a tiny FastAPI server (`src/app.py`). v1 is login and access only: the page is empty and the server has no BigQuery access. Data comes in v2.

Login and access control are Identity-Aware Proxy, not app code:

- The service has no `allUsers` invoker. Only the IAP service agent has `roles/run.invoker`, so every request must pass IAP.
- IAP lets in only the members listed in the Parameter Manager parameter `moneybot-dashboard-users` (global), as a comma-separated list: `user:a@x.com,user:b@x.com`. Terraform grants each one `roles/iap.httpsResourceAccessor`. Empty means nobody.
- To change who gets in, create a new version and bump `dashboard_users_version` (default `v1`) in `variables.tf`, then Deploy:

```bash
echo -n 'user:a@x.com,user:b@x.com' > /tmp/dashboard-users.txt
gcloud parametermanager parameters versions create v2 --parameter=moneybot-dashboard-users --location=global --project=PROJECT_ID --payload-data-from-file=/tmp/dashboard-users.txt && rm /tmp/dashboard-users.txt
```

The parameter itself is created once, by hand, before the first version (`v1`):

```bash
gcloud parametermanager parameters create moneybot-dashboard-users --location=global --parameter-format=UNFORMATTED --project=PROJECT_ID
```
- The service runs as `moneybot-dashboard`, which can only pull its image.

One-time, in the console: configure the OAuth consent screen for the project (Internal if the Workspace org owns it, otherwise External with test users). Run Deploy again if the first `jobs` apply 404s on the IAP service agent.

A project outside a Google Cloud organization also needs a custom OAuth client. IAP's Google-managed client only exists inside an organization, so without one every request gets a 502 `Empty Google Account OAuth client ID(s)/secret(s)`:

1. Google Auth Platform, Clients, Create client, type Web application. Copy the secret (shown once).
2. Edit the client and add the redirect URI `https://iap.googleapis.com/v1/oauth/clientIds/CLIENT_ID:handleRedirect`.
3. Hand it to IAP for the whole project, from your own terminal so the secret stays out of logs:

```bash
cat > /tmp/iap.yaml <<'EOF'
access_settings:
  oauth_settings:
    client_id: CLIENT_ID
    client_secret: CLIENT_SECRET
EOF
gcloud iap settings set /tmp/iap.yaml --project=PROJECT_ID && rm /tmp/iap.yaml
```

While the consent screen is in Testing, only listed test users can sign in, and sign-ins expire after about 7 days. Publish it to avoid that. IAP and the `moneybot-dashboard-users` parameter still decide who gets in.

The URL is the `dashboard_url` Terraform output. The service uses `google-beta` because `iap_enabled` is not in the GA provider yet.

The web app is TypeScript (`tsconfig.json`), built by Create React App. `package.json` has two npm `overrides`: `react-custom-scrollbars-2` is pinned to React 19, because the scrollbar library still declares React 18 as its peer, and `react-error-overlay` is pinned to 6.0.9. `react-icons` is pinned to 5.2.1 because later versions break Chakra's `as` prop types. Keep `package-lock.json` in sync: the image build runs `npm ci`, which fails on any mismatch. Regenerate it with `npm install --package-lock-only` using npm 10, the version in the `node:18` image.

The dashboard is a PWA: installable from the browser, with a manifest, icons, and a service worker (`web/public/service-worker.js`) that caches only the app shell, never `/api/*`. The manifest link uses `crossorigin="use-credentials"` so IAP's cookie goes with the request. The worker only registers in a production build, over HTTPS.

Local run: `make service-dashboard`, then open http://localhost:8080. It frees port 8080, builds the web app, and serves it. Locally there is no IAP, so the email in the navbar is empty. For UI work with hot reload, run the server and `cd services/dashboard/web && npm start` (port 3000, proxies `/api` to 8080).

## Data

BigQuery dataset `moneybot` in the `US` multi-region (`bq_location`), like every other dataset in the project. BigQuery cannot join across locations. Terraform creates the tables. `deletion_protection` is true on each table, so a column change that would recreate the table stops until that flag is turned off. A dbt model must not reuse these table ids.

| Table | One row is |
| --- | --- |
| `runs` | One execution of any job. `id` is a random id |
| `signals` | The price, both 200-day SMAs, the 5-day SMA, the flags, the action, and the reason |
| `orders` | A `cls` order sent to Alpaca. `client_order_id` is the key the job merges on |
| `account_snapshots` | Equity, cash, buying power, and open orders |
| `position_snapshots` | One open position |
| `base_bar` | One split-adjusted bar. The `bars` job reads the column list from [`services/data/dbt/models/base/base_bar.yml`](services/data/dbt/models/base/base_bar.yml). The lookup key is symbol, feed, timeframe, and the bar open time |

## Deploy

The GCP project already exists. The default region is `us-central1`. Cloud Scheduler must be available there. BigQuery uses `US`. There is no database server to keep running.

**Warning:** If this project already has the Cloud SQL instance `moneybot`, the next `infra` apply tries to delete it. The rows in that instance are not copied into BigQuery. Deletion protection blocks the destroy. Turn the API flag off, drop the Cloud SQL resources from state, delete the instance, then apply again:

```bash
gcloud sql instances patch moneybot --project "$PROJECT_ID" --no-deletion-protection --quiet
terraform -chdir=infraestructure state rm \
  google_sql_database_instance.main \
  google_sql_database.bot \
  google_sql_user.bot
gcloud sql instances delete moneybot --project "$PROJECT_ID" --quiet
```

Create a service account named `moneybot-sa`. Do not create a key for it. Before the first Deploy, grant that account **Storage Admin** and **Project IAM Admin**. Those two let it create the state bucket and then keep its other roles in Terraform. It does not need Owner.

GitHub Actions signs in with Workload Identity Federation, so there is no key to store. Each run swaps its GitHub token for a short-lived Google one. Only this repo, matched by its numeric id, can act as `moneybot-sa`. Create this once, by hand:

```bash
PROJECT_NUMBER=$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')
REPO_ID=$(gh api repos/endecasilabo/moneybot --jq .id)
gcloud services enable sts.googleapis.com iamcredentials.googleapis.com --project "$PROJECT_ID"
gcloud iam workload-identity-pools create github --project "$PROJECT_ID" --location global
gcloud iam workload-identity-pools providers create-oidc moneybot --project "$PROJECT_ID" --location global \
  --workload-identity-pool github --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping "google.subject=assertion.sub,attribute.repository_id=assertion.repository_id" \
  --attribute-condition "assertion.repository_id == '$REPO_ID'"
gcloud iam service-accounts add-iam-policy-binding "moneybot-sa@$PROJECT_ID.iam.gserviceaccount.com" --project "$PROJECT_ID" \
  --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/projects/$PROJECT_NUMBER/locations/global/workloadIdentityPools/github/attribute.repository_id/$REPO_ID"
```

The workflows name the provider by project number. For another project, change `workload_identity_provider` in them.

In the repo, open **Settings → Secrets and variables → Actions** and add:

| Name | Kind | Value |
| --- | --- | --- |
| `GCP_PROJECT_ID` | secret | The project id |
| `ALPACA_KEY` | secret | Alpaca key |
| `ALPACA_SECRET` | secret | Alpaca secret |
| `GCP_REGION` | variable | Optional. Workflows use `us-central1` when it is empty |

Terraform state lives in the bucket `PROJECT_ID-moneybot-tfstate`. Alpaca keys live in GitHub Secrets and in Secret Manager. There is no database password.

A merged pull request into `main` runs **Deploy**. Direct pushes to `main` are rejected. An open pull request does not run it. That workflow calls [test.yml](.github/workflows/test.yml), then [infra.yml](.github/workflows/infra.yml) with action `infra`, then [build.yml](.github/workflows/build.yml). Build lists each `services/<service>/Dockerfile` and calls [build_service_image.yml](.github/workflows/build_service_image.yml) once per service. That workflow has no manual trigger. For each service it hashes `Dockerfile` and `requirements.txt`. If `<service>-bedrock:<sha>` is missing, the runner builds `--target bedrock`. Then it hashes the service directory, `config/`, and `dbt/models/base/`. If `<service>:<sha>` is missing, it builds with `BEDROCK_IMAGE` set to that bedrock URI, so a code change does not reinstall dependencies. Then it moves `<service>:latest` to that image. The apply creates Artifact Registry, the BigQuery dataset and tables, Cloud Build IAM, and the empty Alpaca secrets. On the first deploy it does not create the jobs. Once `collector:latest` exists, that apply passes it as `image`, so the jobs stay (an empty `image` would destroy them). After the image push, Build updates every job that runs that service to the new content tag, because a job pins the image digest when it is created or updated. If that apply fails because the Cloud Build account or the Scheduler agent does not exist yet, re-run the failed Deploy.

Then, from **Actions → Infra**, in this order:

1. Action `secrets`. Loads the Alpaca keys into Secret Manager.
2. Action `jobs`. Creates `moneybot-job-data-hourly`, `moneybot-job-data-daily`, and their schedulers `moneybot-scheduler-data-hourly` and `moneybot-scheduler-data-daily`.

Action `schema` runs dbt against BigQuery. The tables already exist after `infra`. A dbt model must not use the table ids `runs`, `signals`, `orders`, `account_snapshots`, `position_snapshots`, or `base_bar`.

That merge is the only test run. A service with no `tests/test_*.py` is skipped. The same run publishes the image. Changing `config/bot.yml` ships when that change merges into `main`. That file is not in the tree after `d15b751`. The jobs read it through `BOT_CONFIG` and refuse to run without `mode: live` and `feed: sip`, so it has to be back before the image runs.

## Infrastructure

GCP layout for moneybot. Terraform in `infraestructure/` creates it.

### What `infraestructure/` owns

| File | What it holds |
| --- | --- |
| [`terraform.tf`](infraestructure/terraform.tf) | Terraform and provider version pins |
| [`backend.tf`](infraestructure/backend.tf) | GCS state backend. The bucket name is passed at `init` |
| [`providers.tf`](infraestructure/providers.tf) | Google provider, project, and region |
| [`variables.tf`](infraestructure/variables.tf) | Inputs. An empty `image` skips the jobs. An empty `dashboard_image` skips the dashboard |
| [`main.tf`](infraestructure/main.tf) | Every resource |
| [`outputs.tf`](infraestructure/outputs.tf) | Image repository and BigQuery dataset id |

Two applies share this config:

| Apply | `image` | What appears |
| --- | --- | --- |
| `infra` | empty | APIs, registry, BigQuery dataset and tables, secret shells, IAM |
| `jobs` | `collector:latest` | The same, plus the Cloud Run jobs and their schedulers |

Alpaca key values are not in Terraform. The Infra workflow action `secrets` writes those Secret Manager versions. Terraform creates the tables the jobs write. See [Deploy](#deploy).

### Architecture

```mermaid
flowchart LR
  actions[GitHub Actions]
  build[Docker build on the runner]
  registry[Artifact Registry]
  snapshot["moneybot-snapshot"]
  bars["data"]
  scheduler[Cloud Scheduler]
  secrets[Secret Manager]
  bq[BigQuery]
  dbtNode[dbt]
  alpaca[Alpaca]

  actions -->|"deploy"| build
  build -->|"push collector:latest"| registry
  registry --> snapshot
  registry --> bars
  scheduler -->|"POST jobs.run"| snapshot
  scheduler -->|"POST jobs.run"| bars
  secrets --> snapshot
  secrets --> bars
  snapshot --> bq
  bars --> bq
  snapshot --> alpaca
  bars --> alpaca
  actions -->|"schema"| dbtNode
  dbtNode -->|"views"| bq
```

Scheduler and the jobs run in `America/New_York`. The job uses its own service account to query BigQuery. There is no database socket and no database password.

### Identities

| Account | Used by | Can do |
| --- | --- | --- |
| `moneybot-sa` | GitHub Actions, keyless | Apply this config and submit Cloud Build. Roles are `google_project_iam_member.deployer` in [`main.tf`](infraestructure/main.tf) |
| `moneybot-job` | The Cloud Run jobs | Edit the BigQuery dataset, run query jobs, read the two Alpaca secrets, pull the image |
| `moneybot-scheduler` | Cloud Scheduler | Call `jobs.run` |
| `moneybot-dashboard` | The dashboard Cloud Run service | Pull the image |
| IAP service agent | Google-managed | Invoke the dashboard. Appears after `iap.googleapis.com` is used once |
| Cloud Build service account | `gcloud builds submit` | Push the image, update a job, write logs, act as `moneybot-job` |
| Scheduler service agent | Google-managed | Mint the OAuth token for `moneybot-scheduler` |

The Cloud Build account and the Scheduler agent do not exist until their APIs have been used once. If `infra` 404s on either binding, run `infra` again.

### What stays out of Terraform

- The GCP project. It already exists.
- The state bucket. The Infra workflow creates `PROJECT_ID-moneybot-tfstate` before apply.
- Alpaca secret versions. The Infra workflow action `secrets` adds them.
- The container image. [build_service_image.yml](.github/workflows/build_service_image.yml) builds it on the GitHub runner, from the repo root. A new service adds `services/<service>/Dockerfile` and its `.dockerignore`. [build.yml](.github/workflows/build.yml) calls Build image once per such directory.
