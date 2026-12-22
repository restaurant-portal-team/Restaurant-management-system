data "aws_caller_identity" "current" {}

resource "aws_kms_key" "vault" {
  description             = "Vault auto-unseal encryption key"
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
      }
    ]
  })

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "Vault"
  }
}

resource "aws_kms_alias" "vault" {
  name          = "alias/restaurant-${var.environment}-vault"
  target_key_id = aws_kms_key.vault.key_id
}