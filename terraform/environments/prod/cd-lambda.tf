data "archive_file" "cd_lambda" {
  type        = "zip"
  source_file = "${path.module}/cd/lambda_deploy.py"
  output_path = "${path.module}/cd/lambda-deploy.zip"
}

resource "aws_cloudwatch_log_group" "cd_lambda" {
  name              = "/aws/lambda/${local.cd_name}"
  retention_in_days = 30

  tags = local.cd_tags
}

resource "aws_lambda_function" "cd" {
  function_name = local.cd_name
  description   = "Controlled EKS continuous deployment"

  role    = aws_iam_role.cd.arn
  runtime = "python3.13"
  handler = "lambda_deploy.handler"

  filename         = data.archive_file.cd_lambda.output_path
  source_code_hash = data.archive_file.cd_lambda.output_base64sha256

  memory_size = 256
  timeout     = 900

  vpc_config {
    subnet_ids = module.vpc.private_subnet_ids

    security_group_ids = [
      aws_security_group.cd.id
    ]
  }

  depends_on = [
    aws_iam_role_policy.cd,
    aws_cloudwatch_log_group.cd_lambda,
    aws_eks_access_entry.cd,
    aws_vpc_security_group_ingress_rule.eks_from_cd,
    aws_vpc_security_group_egress_rule.cd_https
  ]

  tags = local.cd_tags
}

output "cd_lambda_function_name" {
  value = aws_lambda_function.cd.function_name
}