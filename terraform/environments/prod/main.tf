module "vpc" {
  source = "../../modules/vpc"

  aws_region         = var.aws_region
  project_name       = var.project_name
  environment        = var.environment
  vpc_cidr           = var.vpc_cidr
  public_subnets     = var.public_subnets
  private_subnets    = var.private_subnets
  enable_nat_gateway = var.enable_nat_gateway
}

module "s3" {
  source = "../../modules/s3"

  project_name            = var.project_name
  environment             = var.environment
  aws_region              = var.aws_region
  access_logs_bucket_name = module.vpc.access_logs_bucket_name

  depends_on                   = [module.vpc]
  image_upload_allowed_origins = var.image_upload_allowed_origins
}