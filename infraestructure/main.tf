# Two applies, same config:
#   infra — registry, BigQuery, empty Alpaca secrets, IAM. image is empty, so no jobs.
#   jobs  — same, plus Cloud Run jobs and Scheduler once image is set.
# Alpaca secret values are not here. The Infra workflow action secrets writes those versions.

data "google_project" "this" {}

locals {
  # One entry per Cloud Run job. args is the moneybot subcommand. Names are moneybot-job-<key>,
  # and the scheduler for a job is moneybot-scheduler-<key>.
  jobs = {
    data-hourly = {
      args = ["hourly"]
      cron = var.bars_cron
      # Under an hour, so two hourly runs never overlap and write the same bars twice.
      timeout = "3300s"
    }
    data-daily = {
      args = ["daily"]
      cron = var.daily_cron
      # The first run loads daily bars since 2016 for every ETF. A run that times out resumes on the next one.
      timeout = "10800s"
    }
    data-backfill = {
      args = ["backfill"]
      # Empty cron means no scheduler. Run it by hand: gcloud run jobs execute moneybot-job-data-backfill.
      cron = ""
      # Raise this for a bigger backfill. Cloud Run allows up to 86400s.
      timeout = "3600s"
    }
  }
  active_jobs = { for name, job in local.jobs : name => job if var.image != "" }
  # Google-managed identities. Each one appears only after its API has been used once.
  cloudbuild_sa   = "${data.google_project.this.number}@cloudbuild.gserviceaccount.com"
  scheduler_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-cloudscheduler.iam.gserviceaccount.com"
  # GitHub Actions. Not Owner. The state bucket is created before apply, so this account
  # already needs roles/storage.admin and roles/resourcemanager.projectIamAdmin once, by hand.
  deployer_member = "serviceAccount:${var.deployer_account_id}@${var.project_id}.iam.gserviceaccount.com"
  deployer_roles = toset([
    "roles/serviceusage.serviceUsageAdmin",
    "roles/storage.admin",
    "roles/bigquery.admin",
    "roles/artifactregistry.admin",
    "roles/run.admin",
    "roles/cloudscheduler.admin",
    "roles/secretmanager.admin",
    "roles/cloudbuild.builds.editor",
    "roles/iam.serviceAccountAdmin",
    "roles/iam.serviceAccountUser",
    "roles/resourcemanager.projectIamAdmin",
    "roles/iap.admin",
    "roles/parametermanager.admin",
  ])
  # Google-managed IAP identity. Like the scheduler agent, it appears after iap.googleapis.com has been used once.
  iap_agent = "serviceAccount:service-${data.google_project.this.number}@gcp-sa-iap.iam.gserviceaccount.com"
  # Empty dashboard_image skips the dashboard, same as image for the jobs.
  dashboard_on = var.dashboard_image != ""
  # The data source already returns the payload as text: the comma-separated member list.
  dashboard_members = local.dashboard_on ? [
    for m in split(",", data.google_parameter_manager_parameter_version.dashboard_users[0].parameter_data) : trimspace(m) if trimspace(m) != ""
  ] : []
}

# Leave them on if this config is destroyed. Other things in the project may use them.
# iam and cloudresourcemanager must be on before any service account or IAM binding.

resource "google_project_service" "apis" {
  for_each = toset([
    "cloudresourcemanager.googleapis.com",
    "iam.googleapis.com",
    "serviceusage.googleapis.com",
    "run.googleapis.com",
    "bigquery.googleapis.com",
    "cloudscheduler.googleapis.com",
    "secretmanager.googleapis.com",
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "iap.googleapis.com",
    "parametermanager.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

resource "google_project_iam_member" "deployer" {
  for_each   = local.deployer_roles
  project    = var.project_id
  role       = each.value
  member     = local.deployer_member
  depends_on = [google_project_service.apis]
}

# ponytail: API enablement and a new IAM binding are eventually consistent.
# 120s covers the usual delay. A later apply does not wait again. Raise this if a retry still says SERVICE_DISABLED.
resource "time_sleep" "ready" {
  create_duration = "120s"
  depends_on      = [google_project_service.apis, google_project_iam_member.deployer]
}

# Cloud Build pushes {service} and {service}-bedrock here. The job service account only pulls.

resource "google_artifact_registry_repository" "bot" {
  location      = var.region
  repository_id = "moneybot"
  format        = "DOCKER"
  depends_on    = [time_sleep.ready]
}

# Four BigQuery datasets. external holds the raw tables the jobs write.
# staging, intermediate, and mart are empty here. dbt builds those.
# bar column set matches dbt/models/external/bar.yml.

locals {
  layers = toset(["external", "staging", "intermediate", "mart"])
  # Day partition column per external table. Bars by bar time, assets and runs by when they were written.
  partition_field = { ext_run = "started_at", ext_bar = "ts", ext_asset = "checked_at" }
  tables = {
    ext_run = [
      { name = "id", type = "STRING", mode = "REQUIRED" },
      { name = "job", type = "STRING", mode = "REQUIRED" },
      { name = "status", type = "STRING", mode = "REQUIRED" },
      { name = "detail", type = "STRING" },
      { name = "started_at", type = "TIMESTAMP", mode = "REQUIRED" },
      { name = "finished_at", type = "TIMESTAMP" },
    ]
    ext_bar = [
      { name = "id", type = "STRING", mode = "REQUIRED" },
      { name = "symbol", type = "STRING", mode = "REQUIRED" },
      { name = "feed", type = "STRING", mode = "REQUIRED" },
      { name = "timeframe", type = "STRING", mode = "REQUIRED" },
      { name = "ts", type = "TIMESTAMP", mode = "REQUIRED" },
      { name = "open", type = "NUMERIC", mode = "REQUIRED" },
      { name = "high", type = "NUMERIC", mode = "REQUIRED" },
      { name = "low", type = "NUMERIC", mode = "REQUIRED" },
      { name = "close", type = "NUMERIC", mode = "REQUIRED" },
      { name = "volume", type = "NUMERIC", mode = "REQUIRED" },
      { name = "trade_count", type = "INT64" },
      { name = "vwap", type = "NUMERIC" },
    ]
    ext_asset = [
      { name = "id", type = "STRING", mode = "REQUIRED" },
      { name = "symbol", type = "STRING", mode = "REQUIRED" },
      { name = "name", type = "STRING" },
      { name = "exchange", type = "STRING" },
      { name = "asset_class", type = "STRING" },
      { name = "status", type = "STRING" },
      { name = "tradable", type = "BOOL" },
      { name = "marginable", type = "BOOL" },
      { name = "shortable", type = "BOOL" },
      { name = "easy_to_borrow", type = "BOOL" },
      { name = "fractionable", type = "BOOL" },
      { name = "checked_at", type = "TIMESTAMP", mode = "REQUIRED" },
    ]
  }
}

resource "google_bigquery_dataset" "layer" {
  for_each   = local.layers
  dataset_id = each.key
  location   = var.bq_location
  depends_on = [time_sleep.ready]
}

resource "google_bigquery_table" "external" {
  for_each            = local.tables
  dataset_id          = google_bigquery_dataset.layer["external"].dataset_id
  table_id            = each.key
  deletion_protection = true
  schema              = jsonencode(each.value)
  time_partitioning {
    type  = "DAY"
    field = local.partition_field[each.key]
  }
}

# Empty shells. The Infra workflow action secrets writes the Alpaca versions. Terraform does not.

resource "google_secret_manager_secret" "alpaca_key" {
  secret_id = "moneybot-alpaca-key"
  replication {
    auto {}
  }
  depends_on = [time_sleep.ready]
}

resource "google_secret_manager_secret" "alpaca_secret" {
  secret_id = "moneybot-alpaca-secret"
  replication {
    auto {}
  }
  depends_on = [time_sleep.ready]
}

# job: the Cloud Run process. Writes BigQuery, reads secrets, and pulls the image.
# scheduler: Cloud Scheduler calls jobs.run as this account.

resource "google_service_account" "job" {
  account_id   = "moneybot-job"
  display_name = "moneybot Cloud Run job"
  depends_on   = [time_sleep.ready]
}

resource "google_service_account" "scheduler" {
  account_id   = "moneybot-scheduler"
  display_name = "moneybot Cloud Scheduler"
  depends_on   = [time_sleep.ready]
}

# dbt writes staging, intermediate, and mart, so the job editor needs every layer.
resource "google_bigquery_dataset_iam_member" "job_editor" {
  for_each   = local.layers
  dataset_id = google_bigquery_dataset.layer[each.key].dataset_id
  role       = "roles/bigquery.dataEditor"
  member     = "serviceAccount:${google_service_account.job.email}"
}

resource "google_project_iam_member" "job_bq" {
  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = "serviceAccount:${google_service_account.job.email}"
}

# ui_build downloads query results through the BigQuery Storage API.
resource "google_project_iam_member" "job_bq_read_session" {
  project = var.project_id
  role    = "roles/bigquery.readSessionUser"
  member  = "serviceAccount:${google_service_account.job.email}"
}

# Required by dbt_bigquery_monitoring to read INFORMATION_SCHEMA.JOBS.
resource "google_project_iam_member" "job_bq_resource_viewer" {
  project = var.project_id
  role    = "roles/bigquery.resourceViewer"
  member  = "serviceAccount:${google_service_account.job.email}"
}

resource "google_secret_manager_secret_iam_member" "job_alpaca_key" {
  secret_id = google_secret_manager_secret.alpaca_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.job.email}"
}

resource "google_secret_manager_secret_iam_member" "job_alpaca_secret" {
  secret_id = google_secret_manager_secret.alpaca_secret.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.job.email}"
}

resource "google_artifact_registry_repository_iam_member" "job_reader" {
  location   = google_artifact_registry_repository.bot.location
  repository = google_artifact_registry_repository.bot.repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.job.email}"
}

# Scheduler's own service agent mints the OAuth token for moneybot-scheduler.
# This agent does not exist until the Scheduler API has been used once. Re-run infra if this 404s.
resource "google_service_account_iam_member" "scheduler_token_creator" {
  service_account_id = google_service_account.scheduler.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = local.scheduler_agent
  depends_on         = [time_sleep.ready]
}

# Skipped while var.image is empty. Same image, one Cloud Run job per entry in local.jobs.

resource "google_cloud_run_v2_job" "bot" {
  for_each            = local.active_jobs
  name                = "moneybot-job-${each.key}"
  location            = var.region
  deletion_protection = false

  template {
    template {
      service_account = google_service_account.job.email
      timeout         = each.value.timeout
      max_retries     = 0

      containers {
        image = var.image
        args  = each.value.args
        # /tmp is memory on Cloud Run. ui_build keeps the Parquet and DuckDB files there.
        resources {
          limits = {
            cpu    = "2"
            memory = "8Gi"
          }
        }

        env {
          name  = "BOT_CONFIG"
          value = "/app/config.yml"
        }
        env {
          name  = "GCP_PROJECT"
          value = var.project_id
        }
        env {
          name  = "BQ_DATASET"
          value = google_bigquery_dataset.layer["external"].dataset_id
        }
        env {
          name  = "BQ_LOCATION"
          value = var.bq_location
        }
        env {
          name  = "UI_BUCKET"
          value = google_storage_bucket.ui.name
        }
        env {
          name = "ALPACA_KEY"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.alpaca_key.secret_id
              version = "latest"
            }
          }
        }
        env {
          name = "ALPACA_SECRET"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.alpaca_secret.secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [
    time_sleep.ready,
    google_bigquery_table.external,
    google_bigquery_dataset_iam_member.job_editor,
    google_project_iam_member.job_bq,
    google_secret_manager_secret_iam_member.job_alpaca_key,
    google_secret_manager_secret_iam_member.job_alpaca_secret,
    google_artifact_registry_repository_iam_member.job_reader,
  ]
}

# POST :run with an empty JSON body. OAuth token belongs to moneybot-scheduler.

resource "google_cloud_run_v2_job_iam_member" "invoker" {
  for_each = local.active_jobs
  name     = google_cloud_run_v2_job.bot[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler.email}"
}

resource "google_cloud_scheduler_job" "bot" {
  for_each    = { for name, job in local.active_jobs : name => job if job.cron != "" }
  name        = "moneybot-scheduler-${each.key}"
  region      = var.region
  schedule    = each.value.cron
  time_zone   = "America/New_York"
  description = "Run moneybot ${each.key}"

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/projects/${var.project_id}/locations/${var.region}/jobs/${google_cloud_run_v2_job.bot[each.key].name}:run"
    body        = base64encode("{}")
    headers = {
      "Content-Type" = "application/json"
    }
    oauth_token {
      service_account_email = google_service_account.scheduler.email
      scope                 = "https://www.googleapis.com/auth/cloud-platform"
    }
  }

  depends_on = [
    time_sleep.ready,
    google_cloud_run_v2_job_iam_member.invoker,
    google_service_account_iam_member.scheduler_token_creator,
  ]
}

# Pushes the image, then updates a job only if that job already exists.
# serviceAccountUser is required because the job runs as moneybot-job.
# The Cloud Build service account appears after the API is enabled. Re-run infra if this 404s.

resource "google_artifact_registry_repository_iam_member" "cloudbuild_writer" {
  location   = google_artifact_registry_repository.bot.location
  repository = google_artifact_registry_repository.bot.repository_id
  role       = "roles/artifactregistry.writer"
  member     = "serviceAccount:${local.cloudbuild_sa}"
  depends_on = [time_sleep.ready]
}

resource "google_project_iam_member" "cloudbuild_run" {
  project    = var.project_id
  role       = "roles/run.developer"
  member     = "serviceAccount:${local.cloudbuild_sa}"
  depends_on = [time_sleep.ready]
}

# Cloud Build writes its own build logs. Without this, the build fails after the push.

resource "google_project_iam_member" "cloudbuild_logs" {
  project    = var.project_id
  role       = "roles/logging.logWriter"
  member     = "serviceAccount:${local.cloudbuild_sa}"
  depends_on = [time_sleep.ready]
}

resource "google_service_account_iam_member" "cloudbuild_runs_as_job" {
  service_account_id = google_service_account.job.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${local.cloudbuild_sa}"
  depends_on         = [time_sleep.ready]
}

# Dashboard: Purity UI plus a tiny API in one Cloud Run service. No BigQuery access yet (v2).
# IAP does the Google login. Only the IAP service agent can invoke the service, so there is no
# path around IAP. The Parameter Manager members decide who IAP lets in. Skipped while var.dashboard_image is empty.
# Before first use, configure the OAuth consent screen for the project (console, one time).

resource "google_service_account" "dashboard" {
  account_id   = "moneybot-dashboard"
  display_name = "moneybot dashboard"
  depends_on   = [time_sleep.ready]
}

resource "google_artifact_registry_repository_iam_member" "dashboard_reader" {
  location   = google_artifact_registry_repository.bot.location
  repository = google_artifact_registry_repository.bot.repository_id
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.dashboard.email}"
}

resource "google_service_account_iam_member" "cloudbuild_runs_as_dashboard" {
  service_account_id = google_service_account.dashboard.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${local.cloudbuild_sa}"
  depends_on         = [time_sleep.ready]
}

# Read-only access to external.ext_run plus permission to run BigQuery query jobs.
resource "google_project_iam_member" "dashboard_bq_job_user" {
  project = var.project_id
  role    = "roles/bigquery.jobUser"
  member  = "serviceAccount:${google_service_account.dashboard.email}"
}

# Needed to query region-us.INFORMATION_SCHEMA.JOBS for 7-day cost charts.
resource "google_project_iam_member" "dashboard_bq_resource_viewer" {
  project = var.project_id
  role    = "roles/bigquery.resourceViewer"
  member  = "serviceAccount:${google_service_account.dashboard.email}"
}

resource "google_bigquery_dataset_iam_member" "dashboard_external_viewer" {
  dataset_id = google_bigquery_dataset.layer["external"].dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${google_service_account.dashboard.email}"
}

# Candlesticks reads staging.stg_hourly_bars and staging.stg_daily_bars.
resource "google_bigquery_dataset_iam_member" "dashboard_staging_viewer" {
  dataset_id = google_bigquery_dataset.layer["staging"].dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${google_service_account.dashboard.email}"
}

# Candlesticks reads intermediate.int_candlesticks.
resource "google_bigquery_dataset_iam_member" "dashboard_intermediate_viewer" {
  dataset_id = google_bigquery_dataset.layer["intermediate"].dataset_id
  role       = "roles/bigquery.dataViewer"
  member     = "serviceAccount:${google_service_account.dashboard.email}"
}

resource "google_storage_bucket" "ui" {
  name                        = "${var.project_id}-moneybot-ui"
  location                    = var.bq_location
  uniform_bucket_level_access = true
  depends_on                  = [time_sleep.ready]
}

resource "google_storage_bucket_iam_member" "job_ui_writer" {
  bucket = google_storage_bucket.ui.name
  role   = "roles/storage.objectAdmin"
  member = "serviceAccount:${google_service_account.job.email}"
}

resource "google_storage_bucket_iam_member" "dashboard_ui_reader" {
  bucket = google_storage_bucket.ui.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.dashboard.email}"
}

resource "google_cloud_run_v2_service" "dashboard" {
  provider            = google-beta
  count               = local.dashboard_on ? 1 : 0
  name                = "moneybot-cloudrun-dashboard"
  location            = var.region
  launch_stage        = "BETA"
  iap_enabled         = true
  ingress             = "INGRESS_TRAFFIC_ALL"
  deletion_protection = false

  template {
    service_account = google_service_account.dashboard.email
    scaling {
      # Always warm: a cold start downloads the whole DuckDB file.
      min_instance_count = 1
      max_instance_count = 2
    }
    containers {
      image = var.dashboard_image
      # /tmp is memory. A refresh briefly holds the old and the new DuckDB file.
      resources {
        limits = {
          cpu    = "1"
          memory = "2Gi"
        }
      }
      # Read by src/app.py. The data jobs use the same names.
      env {
        name  = "GCP_PROJECT"
        value = var.project_id
      }
      env {
        name  = "BQ_DATASET"
        value = google_bigquery_dataset.layer["external"].dataset_id
      }
      env {
        name  = "BQ_LOCATION"
        value = var.bq_location
      }
      env {
        name  = "UI_BUCKET"
        value = google_storage_bucket.ui.name
      }
    }
  }

  depends_on = [
    time_sleep.ready,
    google_artifact_registry_repository_iam_member.dashboard_reader,
  ]
}

# The only invoker. A request that does not come through IAP gets a 403 from Cloud Run.
# This agent does not exist until the IAP API has been used once. Re-run infra if this 404s.
resource "google_cloud_run_v2_service_iam_member" "dashboard_iap_invoker" {
  count    = local.dashboard_on ? 1 : 0
  name     = google_cloud_run_v2_service.dashboard[0].name
  location = var.region
  role     = "roles/run.invoker"
  member   = local.iap_agent
}

# Member list lives in Parameter Manager, not git. The parameter and its versions are created with
# gcloud, not Terraform. Terraform only reads the version. See readme.md.
data "google_parameter_manager_parameter_version" "dashboard_users" {
  count                = local.dashboard_on ? 1 : 0
  parameter            = "moneybot-dashboard-users"
  parameter_version_id = var.dashboard_users_version
}

# Who may sign in. Anyone else gets an IAP 403 after the Google login.
# A binding takes the whole list, so the members can come from data. for_each over them does not plan.
# Authoritative: members added to this role by hand are removed on the next apply.
resource "google_iap_web_cloud_run_service_iam_binding" "dashboard_users" {
  count                  = local.dashboard_on ? 1 : 0
  project                = var.project_id
  location               = var.region
  cloud_run_service_name = google_cloud_run_v2_service.dashboard[0].name
  role                   = "roles/iap.httpsResourceAccessor"
  members                = local.dashboard_members
}
