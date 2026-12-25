# data service

Pulls Alpaca bars and asset details into BigQuery, then runs dbt on them. One image, three Cloud Run jobs. Each run is one process: `python entrypoint.py <run>`.

## Layout

| Path | What it is |
| --- | --- |
| `entrypoint.py` | Image entrypoint. Takes one run name and calls `Job.run` |
| `config.yml` | What runs: env var names, schemas, symbol groups, job templates, and the runs that combine them |
| `assets/etfs.txt` | The ETF universe, one ticker per line. `#` starts a comment |
| `src/jobs.py` | Reads `config.yml` and executes each job of a run in order |
| `src/bars.py` | Alpaca bars for one symbol and timeframe, written to `external.ext_bar` |
| `src/assets.py` | Alpaca asset details for one symbol, written to `external.ext_asset` |
| `src/dbt.py` | `DbtJob`: copies the dbt project to `/tmp`, runs `dbt deps`, then `dbt build` |
| `src/strategy.py` | The SPY rules (`decide`) and their replay over stored daily bars (`replay`). Sends no orders |
| `src/duck.py` | `DuckJob`: builds the dashboard DuckDB file, including the simulated signals in `mart_signals` |
| `src/db.py` | BigQuery helpers. Writes the `ext_run` status row (`running`, then `ok` or `error`) |
| `dbt/` | dbt project. Models in `models/external` (declared sources), `models/staging` (cleaned bars) |
| `tests/` | `unittest` tests. `test_config.py` checks `config.yml` itself |

## Runs

Defined in `config.yml` under `runs`. Each Cloud Run job runs one of these.

| Run | Cloud Run job | Schedule (New York) | Does |
| --- | --- | --- | --- |
| `hourly` | `moneybot-job-data-hourly` | `35 10-16 * * 1-5` | `asset` for the ETFs, `hourly_bar` for the ETFs, then `dbt_build` |
| `daily` | `moneybot-job-data-daily` | `35 0 * * *` | `daily_bar` for the ETFs, then `dbt_build` |
| `backfill` | `moneybot-job-data-backfill` | manual only | `hourly_backfill` and `daily_backfill` from Jan 1 of this year |
| `etf` | none | manual | `asset`, `hourly_bar`, `daily_bar` |
| `dbt` | none | manual | `dbt_build` only |

Schedules are Terraform variables in `infraestructure/variables.tf`. The job list is in `infraestructure/main.tf`.

Bars are never written twice. Each run starts after the newest bar already stored for that symbol, feed, and timeframe. If a run is missed, the next one fills the gap. Alpaca bars are SIP only, and the newest bar requested is 15 minutes old.

## Config

`config.yml` names env vars, not values. `env.GCP_PROJECT_ID` means `os.environ["GCP_PROJECT_ID"]`. Every name must exist in `environment.yml`, in lowercase. The job refuses to run unless `mode` is `live` and `feed` is `sip`. It also refuses a paper API URL.

Env vars the job reads: `GCP_PROJECT_ID`, `BQ_LOCATION`, `ALPACA_KEY`, `ALPACA_SECRET`. Raw tables always live in the `external` dataset.

`BOT_CONFIG` points at the config file. It defaults to `services/data/config.yml`, which works from the repo root.

## Run locally

From `services/data`, with the env vars set:

```bash
python entrypoint.py etf
```

Tests, from `services/data`:

```bash
python -m unittest tests.test_config tests.test_dbt
```

## Image and deploy

The image build context is this directory. `.dockerignore` allows only `entrypoint.py`, `requirements.txt`, `config.yml`, `assets/etfs.txt`, `src/`, and the dbt project files. `dbt deps` runs at build time, so the job starts without network access.

Deploy is covered in the root [readme](../../readme.md). Manual dbt commands from any branch go through the 🧱 DBT workflow.
