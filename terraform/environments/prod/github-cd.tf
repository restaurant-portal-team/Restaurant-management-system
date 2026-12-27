resource "aws_iam_role" "github_deployer" {
  name                 = "restaurant-${var.environment}-github-deployer"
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

  tags = local.cd_tags
}

resource "aws_iam_role_policy" "github_deployer" {
  name = "InvokeRestaurantDeployment"
  role = aws_iam_role.github_deployer.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.cd.arn
      }
    ]
  })
}

output "github_deployer_role_arn" {
  value = aws_iam_role.github_deployer.arn
}