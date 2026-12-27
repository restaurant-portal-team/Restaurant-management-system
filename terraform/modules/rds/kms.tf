data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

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
          Service = "logs.${data.aws_region.current.region}.amazonaws.com"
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
              "arn:aws:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/rds/instance/${local.identifier}/${log_type}"
            ]
          }
        }
      },
      {
        Sid    = "AllowCloudWatchLogsDescribeKey"
        Effect = "Allow"

        Principal = {
          Service = "logs.${data.aws_region.current.region}.amazonaws.com"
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
}

resource "aws_kms_alias" "database_logs" {
  name          = "alias/restaurant-${var.environment}-rds-logs"
  target_key_id = aws_kms_key.database_logs.key_id
}