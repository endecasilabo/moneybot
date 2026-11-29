# Printed after apply. The running job gets GCP_PROJECT, BQ_DATASET, and BQ_LOCATION from its container env.

output "image_repository" {
  description = "Artifact Registry repository. Cloud Build pushes {service} and {service}-bedrock under it."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.bot.repository_id}"
}

output "dataset_id" {
  description = "BigQuery dataset the jobs write. The job receives this as BQ_DATASET."
  value       = google_bigquery_dataset.layer["external"].dataset_id
}

output "datasets" {
  description = "external, staging, intermediate, and mart."
  value       = [for name in local.layers : google_bigquery_dataset.layer[name].dataset_id]
}
