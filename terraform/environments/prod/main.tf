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

module "rds" {
  source = "../../modules/rds"

  project_name       = var.project_name
  environment        = var.environment
  vpc_id             = module.vpc.vpc_id
  private_subnet_ids = module.vpc.private_subnet_ids

  instance_class = "db.t4g.micro"
  database_name  = "restaurant_prod"
}

module "ecr" {
  source = "../../modules/ecr"

  project_name       = var.project_name
  environment        = var.environment
  aws_region         = var.aws_region
  vpc_id             = module.vpc.vpc_id
  vpc_cidr_block     = module.vpc.vpc_cidr_block
  private_subnet_ids = module.vpc.private_subnet_ids

  enable_vpc_endpoints     = var.enable_ecr_vpc_endpoints
  cd_image_reader_role_arn = aws_iam_role.cd.arn
}

module "eks" {
  source = "../../modules/eks"

  project_name       = var.project_name
  environment        = var.environment
  aws_region         = var.aws_region
  vpc_id             = module.vpc.vpc_id
  private_subnet_ids = module.vpc.private_subnet_ids

  kubernetes_version = "1.37"
  node_instance_type = "m7i-flex.large"
  admin_user_name    = "aws-test-user"
  admin_cidrs        = var.eks_admin_cidrs

  depends_on = [
    module.ecr
  ]
}