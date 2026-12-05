# Default provider. Every resource in this directory uses this project and region.
# google-beta is only for the dashboard service: iap_enabled on Cloud Run is not in the GA provider yet.

provider "google" {
  project = var.project_id
  region  = var.region
}

provider "google-beta" {
  project = var.project_id
  region  = var.region
}
