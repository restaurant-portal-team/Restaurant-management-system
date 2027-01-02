output "api_id" {
  value = aws_apigatewayv2_api.restaurant.id
}

output "api_endpoint" {
  value = aws_apigatewayv2_api.restaurant.api_endpoint
}

output "public_images_bucket_name" {
  value = module.s3.public_bucket_name
}

output "private_images_bucket_name" {
  value = module.s3.private_bucket_name
}

output "application_images_policy_arn" {
  value = module.s3.application_images_policy_arn
}

output "flow_logs_bucket_arn" {
  value = module.log_buckets.flow_logs_bucket_arn
}

output "ecr_repository_urls" {
  value = module.ecr.repository_urls
}

output "ecr_repository_arns" {
  value = module.ecr.repository_arns
}

output "github_oidc_provider_arn" {
  value = aws_iam_openid_connect_provider.github.arn
}

output "eks_kms_key_arn" {
  value = aws_kms_key.cluster.arn
}

output "rds_logs_kms_key_arn" {
  value = aws_kms_key.database_logs.arn
}

output "cd_log_group_arn" {
  value = aws_cloudwatch_log_group.cd_lambda.arn
}

output "vault_kms_key_id" {
  value = aws_kms_key.vault.key_id
}

output "vault_kms_key_arn" {
  value = aws_kms_key.vault.arn
}

