data "aws_caller_identity" "current" {}

locals {
  eks_cluster_name = "restaurant-${var.environment}-eks"
  rds_identifier   = "restaurant-${var.environment}-postgres"

  eks_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "EKS"
  }
}

resource "aws_kms_key" "cluster" {
  description             = "Encryption key for EKS data and control plane logs"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "EnableAccountIAMPermissions"
        Effect = "Allow"

        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }

        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowCloudWatchLogsEncryption"
        Effect = "Allow"

        Principal = {
          Service = "logs.${var.aws_region}.amazonaws.com"
        }

        Action = [
          "kms:Encrypt",
          "kms:Decrypt",
          "kms:ReEncrypt*",
          "kms:GenerateDataKey*"
        ]

        Resource = "*"

        Condition = {
          ArnEquals = {
            "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/eks/${local.eks_cluster_name}/cluster"
          }
        }
      },
      {
        Sid    = "AllowCloudWatchDescribeKey"
        Effect = "Allow"

        Principal = {
          Service = "logs.${var.aws_region}.amazonaws.com"
        }

        Action   = "kms:DescribeKey"
        Resource = "*"
      }
    ]
  })

  tags = local.eks_tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "cluster" {
  name          = "alias/${local.eks_cluster_name}"
  target_key_id = aws_kms_key.cluster.key_id
}

resource "aws_cloudwatch_log_group" "cluster" {
  name              = "/aws/eks/${local.eks_cluster_name}/cluster"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.cluster.arn

  tags = local.eks_tags
}

resource "aws_kms_key" "database_logs" {
  description             = "KMS key for PostgreSQL logs and Performance Insights"
  deletion_window_in_days = 30
  enable_key_rotation     = true

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "EnableAccountIAMPermissions"
        Effect = "Allow"

        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root"
        }

        Action   = "kms:*"
        Resource = "*"
      },
      {
        Sid    = "AllowCloudWatchLogsEncryption"
        Effect = "Allow"

        Principal = {
          Service = "logs.${var.aws_region}.amazonaws.com"
        }

        Action = [
          "kms:Encrypt",
          "kms:Decrypt",
          "kms:ReEncrypt*",
          "kms:GenerateDataKey*"
        ]

        Resource = "*"

        Condition = {
          ArnEquals = {
            "kms:EncryptionContext:aws:logs:arn" = [
              for log_type in ["postgresql", "upgrade"] :
              "arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/rds/instance/${local.rds_identifier}/${log_type}"
            ]
          }
        }
      },
      {
        Sid    = "AllowCloudWatchLogsDescribeKey"
        Effect = "Allow"

        Principal = {
          Service = "logs.${var.aws_region}.amazonaws.com"
        }

        Action   = "kms:DescribeKey"
        Resource = "*"
      }
    ]
  })

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "DatabaseLogs"
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_kms_alias" "database_logs" {
  name          = "alias/restaurant-${var.environment}-rds-logs"
  target_key_id = aws_kms_key.database_logs.key_id
}

resource "aws_cloudwatch_log_group" "database" {
  for_each = toset(["postgresql", "upgrade"])

  name              = "/aws/rds/instance/${local.rds_identifier}/${each.key}"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.database_logs.arn

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "DatabaseLogs"
  }
}

resource "aws_cloudwatch_log_group" "cd_lambda" {
  name              = "/aws/lambda/restaurant-${var.environment}-eks-deploy"
  retention_in_days = 30

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "ContinuousDeployment"
  }
}
