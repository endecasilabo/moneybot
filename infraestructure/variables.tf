# Inputs. An empty image is how `infra` applies without creating the jobs.

variable "deployer_account_id" {
  type        = string
  default     = "moneybot-sa"
  description = "Existing GitHub Actions service account. Terraform does not create it."
}

variable "image" {
  type        = string
  default     = ""
  description = "bot image URI with tag. Empty skips the Cloud Run jobs and the schedulers, so infra can apply before the first image exists."
}

variable "project_id" {
  type        = string
  description = "Existing GCP project. Terraform does not create it."
}

variable "region" {
  type        = string
  default     = "us-central1"
  description = "Region for Cloud Run, Artifact Registry, and Cloud Scheduler. Scheduler must be available here."
}

variable "bq_location" {
  type        = string
  default     = "US"
  description = "BigQuery location. Every dataset in the project is in US, and BigQuery cannot join across locations."
}

variable "bars_cron" {
  type        = string
  default     = "35 10-16 * * 1-5"
  description = "America/New_York. Minute 35, 10:00-16:59, weekdays. Stores 1Hour SIP bars. A later run starts after the last stored bar."
}

variable "daily_cron" {
  type        = string
  default     = "35 0 * * *"
  description = "America/New_York. 00:35 every day. Stores 1Day SIP bars for the etf universe."
}

variable "snapshot_cron" {
  type        = string
  default     = "*/15 9-16 * * 1-5"
  description = "America/New_York. Every 15 minutes, 09:00-16:59, weekdays. Read-only account snapshot."
}

variable "dashboard_image" {
  type        = string
  default     = ""
  description = "dashboard image URI with tag. Empty skips the dashboard Cloud Run service, so infra can apply before the first image exists."
}

variable "dashboard_users" {
  type        = string
  default     = ""
  description = "Comma-separated IAM members allowed through IAP, for example user:a@x.com,group:team@x.com. Empty means nobody can open the dashboard."
  validation {
    condition     = alltrue([for m in split(",", var.dashboard_users) : trimspace(m) == "" || can(regex("^(user|group|domain):", trimspace(m)))])
    error_message = "Each member must start with user:, group:, or domain:."
  }
}
