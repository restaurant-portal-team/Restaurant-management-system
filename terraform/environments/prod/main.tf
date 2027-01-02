module "vpc" {
  source = "../../modules/vpc"

  aws_region         = var.aws_region
  project_name       = var.project_name
  environment        = var.environment
  vpc_cidr           = var.vpc_cidr
  public_subnets     = var.public_subnets
  private_subnets    = var.private_subnets
  enable_nat_gateway = var.enable_nat_gateway

  flow_logs_bucket_arn = local.persistent.flow_logs_bucket_arn
}

module "rds" {
  source = "../../modules/rds"

  project_name       = var.project_name
  environment        = var.environment
  vpc_id             = module.vpc.vpc_id
  private_subnet_ids = module.vpc.private_subnet_ids

  instance_class = "db.t4g.micro"
  database_name  = "restaurant_prod"

  logs_kms_key_arn = local.persistent.rds_logs_kms_key_arn
}

module "ecr" {
  source = "../../modules/ecr-endpoints"

  project_name       = var.project_name
  environment        = var.environment
  aws_region         = var.aws_region
  vpc_id             = module.vpc.vpc_id
  vpc_cidr_block     = module.vpc.vpc_cidr_block
  private_subnet_ids = module.vpc.private_subnet_ids

  enable_vpc_endpoints     = var.enable_ecr_vpc_endpoints
  cd_image_reader_role_arn = aws_iam_role.cd.arn
  repository_arns          = local.persistent.ecr_repository_arns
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
  kms_key_arn        = local.persistent.eks_kms_key_arn

  # Nodes need the NAT route and the registry endpoints before they can join the cluster.
  depends_on = [
    module.vpc,
    module.ecr
  ]
}
