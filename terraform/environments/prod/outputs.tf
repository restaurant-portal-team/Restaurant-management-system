output "vpc_id" {
  description = "Production VPC ID"
  value       = module.vpc.vpc_id
}

output "vpc_cidr_block" {
  description = "Production VPC CIDR block"
  value       = module.vpc.vpc_cidr_block
}

output "public_subnet_ids" {
  description = "Production public subnet IDs"
  value       = module.vpc.public_subnet_ids
}

output "private_subnet_ids" {
  description = "Production private subnet IDs"
  value       = module.vpc.private_subnet_ids
}

output "public_route_table_id" {
  description = "Public route table ID"
  value       = module.vpc.public_route_table_id
}

output "private_route_table_id" {
  description = "Private route table ID"
  value       = module.vpc.private_route_table_id
}

output "s3_vpc_endpoint_id" {
  description = "S3 Gateway VPC Endpoint ID"
  value       = module.vpc.s3_vpc_endpoint_id
}

output "public_images_bucket_name" {
  value = local.persistent.public_images_bucket_name
}

output "private_images_bucket_name" {
  value = local.persistent.private_images_bucket_name
}

output "application_images_policy_arn" {
  value = local.persistent.application_images_policy_arn
}

output "rds_identifier" {
  value = module.rds.db_identifier
}

output "rds_address" {
  value = module.rds.db_address
}

output "rds_endpoint" {
  value = module.rds.db_endpoint
}

output "rds_port" {
  value = module.rds.db_port
}

output "rds_database_name" {
  value = module.rds.db_name
}

output "rds_security_group_id" {
  value = module.rds.db_security_group_id
}

output "rds_master_secret_arn" {
  value = module.rds.db_master_secret_arn
}

output "ecr_frontend_repository_url" {
  value = local.persistent.ecr_repository_urls["frontend"]
}

output "ecr_backend_repository_url" {
  value = local.persistent.ecr_repository_urls["backend"]
}

output "ecr_repository_arns" {
  value = local.persistent.ecr_repository_arns
}

output "ecr_vpc_endpoint_ids" {
  value = module.ecr.vpc_endpoint_ids
}

output "eks_cluster_name" {
  value = module.eks.cluster_name
}

output "eks_cluster_endpoint" {
  value = module.eks.cluster_endpoint
}

output "eks_cluster_ca_data" {
  value = module.eks.cluster_ca_data
}

output "eks_oidc_issuer" {
  value = module.eks.oidc_issuer
}

output "eks_cluster_security_group_id" {
  value = module.eks.cluster_security_group_id
}

output "eks_node_group_name" {
  value = module.eks.node_group_name
}

output "eks_node_role_arn" {
  value = module.eks.node_role_arn
}

output "eks_auth_endpoint_id" {
  value = module.eks.eks_auth_endpoint_id
}

output "backend_iam_role_arn" {
  description = "IAM role used by the backend application pods"
  value       = aws_iam_role.backend.arn
}

output "backend_pod_identity_association_id" {
  description = "Backend EKS Pod Identity association ID"
  value       = aws_eks_pod_identity_association.backend.association_id
}

output "security_alerts_queue_url" {
  value = local.persistent.security_alerts_queue_url
}

output "github_ecr_publisher_role_arn" {
  value = local.persistent.github_ecr_publisher_role_arn
}
