data "aws_caller_identity" "current" {}

resource "aws_security_group" "endpoints" {
  count = var.enable_vpc_endpoints ? 1 : 0

  name        = "restaurant-${var.environment}-ecr-endpoints-sg"
  description = "Security group for private ECR interface endpoints"
  vpc_id      = var.vpc_id

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "ECREndpoints"
  }
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  count = var.enable_vpc_endpoints ? 1 : 0

  security_group_id = aws_security_group.endpoints[0].id
  description       = "Allow HTTPS from VPC workloads"

  cidr_ipv4   = var.vpc_cidr_block
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

resource "aws_vpc_endpoint" "ecr" {
  for_each = var.enable_vpc_endpoints ? toset([
    "ecr.api",
    "ecr.dkr"
  ]) : toset([])

  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.${each.key}"
  vpc_endpoint_type = "Interface"

  subnet_ids          = var.private_subnet_ids
  security_group_ids  = [aws_security_group.endpoints[0].id]
  private_dns_enabled = true

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = concat(
      [
        {
          Sid       = "AllowAccountImagePull"
          Effect    = "Allow"
          Principal = "*"

          Action = [
            "ecr:GetAuthorizationToken",
            "ecr:BatchCheckLayerAvailability",
            "ecr:BatchGetImage",
            "ecr:GetDownloadUrlForLayer"
          ]

          Resource = "*"

          Condition = {
            StringEquals = {
              "aws:PrincipalAccount" = data.aws_caller_identity.current.account_id
            }
          }
        }
      ],
      each.key == "ecr.api" && var.cd_image_reader_role_arn != null ? [
        {
          Sid       = "AllowCDImageVerification"
          Effect    = "Allow"
          Principal = "*"

          Action = [
            "ecr:DescribeImages"
          ]

          Resource = [
            aws_ecr_repository.images["frontend"].arn,
            aws_ecr_repository.images["backend"].arn
          ]

          Condition = {
            ArnEquals = {
              "aws:PrincipalArn" = var.cd_image_reader_role_arn
            }
          }
        }
      ] : []
    )
  })

  tags = {
    Name        = "restaurant-${var.environment}-${replace(each.key, ".", "-")}"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "ECREndpoint"
  }
}