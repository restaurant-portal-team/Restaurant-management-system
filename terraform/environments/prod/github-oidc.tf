data "aws_caller_identity" "github_publisher" {}

resource "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"

  client_id_list = [
    "sts.amazonaws.com"
  ]

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}

resource "aws_iam_role" "github_ecr_publisher" {
  name                 = "restaurant-${var.environment}-github-ecr-publisher"
  max_session_duration = 3600

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Principal = {
          Federated = aws_iam_openid_connect_provider.github.arn
        }

        Action = "sts:AssumeRoleWithWebIdentity"

        Condition = {
          StringEquals = {
            "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"

            "token.actions.githubusercontent.com:sub" = [
              "repo:restaurant-portal-team@358826678/Restaurant-management-system@1459806860:ref:refs/heads/infra/terraform",
              "repo:restaurant-portal-team@358826678/Restaurant-management-system@1459806860:ref:refs/heads/main"
            ]
          }
        }
      }
    ]
  })

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "GitHubActions"
  }
}

resource "aws_iam_role_policy" "github_ecr_publisher" {
  name = "PublishRestaurantImages"
  role = aws_iam_role.github_ecr_publisher.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid      = "AuthenticateECR"
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Sid    = "PublishRestaurantImages"
        Effect = "Allow"

        Action = [
          "ecr:BatchCheckLayerAvailability",
          "ecr:InitiateLayerUpload",
          "ecr:UploadLayerPart",
          "ecr:CompleteLayerUpload",
          "ecr:PutImage",
          "ecr:BatchGetImage",
          "ecr:DescribeImages"
        ]

        Resource = [
          "arn:aws:ecr:${var.aws_region}:${data.aws_caller_identity.github_publisher.account_id}:repository/restaurant-${var.environment}-backend",
          "arn:aws:ecr:${var.aws_region}:${data.aws_caller_identity.github_publisher.account_id}:repository/restaurant-${var.environment}-frontend"
        ]
      }
    ]
  })
}

output "github_ecr_publisher_role_arn" {
  value = aws_iam_role.github_ecr_publisher.arn
}