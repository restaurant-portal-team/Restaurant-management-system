# First layer: storage, registry, keys, logs, the public API and the identities of CI and monitoring.

module "log_buckets" {
  source = "../../modules/log-buckets"

  project_name = var.project_name
  environment  = var.environment
  aws_region   = var.aws_region
}

module "s3" {
  source = "../../modules/s3"

  project_name                 = var.project_name
  environment                  = var.environment
  aws_region                   = var.aws_region
  access_logs_bucket_name      = module.log_buckets.access_logs_bucket_name
  image_upload_allowed_origins = [aws_apigatewayv2_api.restaurant.api_endpoint]
}

module "ecr" {
  source = "../../modules/ecr"

  project_name = var.project_name
  environment  = var.environment
}
