resource "aws_iam_role" "vault" {
  name = "restaurant-${var.environment}-vault-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "ec2.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}

resource "aws_iam_role_policy" "vault_kms" {
  name = "vault-auto-unseal"
  role = aws_iam_role.vault.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "kms:Encrypt",
          "kms:Decrypt",
          "kms:DescribeKey"
        ]
        Resource = aws_kms_key.vault.arn
      }
    ]
  })
}

resource "aws_iam_role_policy_attachment" "ssm" {
  role       = aws_iam_role.vault.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "vault" {
  name = "restaurant-${var.environment}-vault-profile"
  role = aws_iam_role.vault.name
}

resource "aws_iam_role_policy" "vault_tailscale_enrollment" {
  name = "vault-tailscale-enrollment"
  role = aws_iam_role.vault.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid      = "ReadTailscaleEnrollmentKey"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = "arn:aws:ssm:${data.aws_region.ansible_transfer.region}:${data.aws_caller_identity.current.account_id}:parameter/restaurant/${var.environment}/vault/tailscale-auth-key"
      },
      {
        Sid    = "RestrictOtherParameterAccess"
        Effect = "Deny"

        Action = [
          "ssm:GetParameter",
          "ssm:GetParameters",
          "ssm:GetParametersByPath"
        ]

        NotResource = "arn:aws:ssm:${data.aws_region.ansible_transfer.region}:${data.aws_caller_identity.current.account_id}:parameter/restaurant/${var.environment}/vault/tailscale-auth-key"
      }
    ]
  })
}