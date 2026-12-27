locals {
  cd_name       = "restaurant-${var.environment}-eks-deploy"
  cd_account_id = data.aws_caller_identity.github_publisher.account_id

  cd_project_arn = "arn:aws:codebuild:${var.aws_region}:${local.cd_account_id}:project/${local.cd_name}"

  cd_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "ContinuousDeployment"
  }
}

resource "aws_security_group" "cd" {
  name        = local.cd_name
  description = "Private CodeBuild deployment workload"
  vpc_id      = module.vpc.vpc_id

  tags = local.cd_tags
}

resource "aws_vpc_security_group_egress_rule" "cd_https" {
  security_group_id = aws_security_group.cd.id

  description = "HTTPS access to AWS APIs and EKS"
  cidr_ipv4   = "0.0.0.0/0"
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

resource "aws_vpc_security_group_ingress_rule" "eks_from_cd" {
  security_group_id            = module.eks.cluster_security_group_id
  referenced_security_group_id = aws_security_group.cd.id

  description = "Allow CodeBuild to access private Kubernetes API"
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

resource "aws_cloudwatch_log_group" "cd" {
  name              = "/aws/codebuild/${local.cd_name}"
  retention_in_days = 30

  tags = local.cd_tags
}

resource "aws_iam_role" "cd" {
  name = "${local.cd_name}-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Principal = {
          Service = "lambda.amazonaws.com"
        }

        Action = "sts:AssumeRole"
      }
    ]
  })

  tags = local.cd_tags
}

resource "aws_iam_role_policy" "cd" {
  name = "RestaurantDeploymentPermissions"
  role = aws_iam_role.cd.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid      = "DescribeRestaurantCluster"
        Effect   = "Allow"
        Action   = "eks:DescribeCluster"
        Resource = "arn:aws:eks:${var.aws_region}:${local.cd_account_id}:cluster/${module.eks.cluster_name}"
      },
      {
        Sid    = "VerifyPublishedImages"
        Effect = "Allow"
        Action = "ecr:DescribeImages"

        Resource = [
          "arn:aws:ecr:${var.aws_region}:${local.cd_account_id}:repository/restaurant-${var.environment}-frontend",
          "arn:aws:ecr:${var.aws_region}:${local.cd_account_id}:repository/restaurant-${var.environment}-backend"
        ]
      },
      {
        Sid    = "WriteDeploymentLogs"
        Effect = "Allow"

        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]

        Resource = "${aws_cloudwatch_log_group.cd_lambda.arn}:*"
      },
      {
        Sid    = "LambdaVpcNetworkAccess"
        Effect = "Allow"

        Action = [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSubnets",
          "ec2:DeleteNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses"
        ]

        Resource = "*"
      },
      {
        Sid    = "PreventFunctionCodeChangingNetwork"
        Effect = "Deny"

        Action = [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeSubnets",
          "ec2:DeleteNetworkInterface",
          "ec2:AssignPrivateIpAddresses",
          "ec2:UnassignPrivateIpAddresses"
        ]

        Resource = "*"

        Condition = {
          ArnEquals = {
            "lambda:SourceFunctionArn" = "arn:aws:lambda:${var.aws_region}:${local.cd_account_id}:function:${local.cd_name}"
          }
        }
      }
    ]
  })
}

resource "aws_eks_access_entry" "cd" {
  cluster_name      = module.eks.cluster_name
  principal_arn     = aws_iam_role.cd.arn
  type              = "STANDARD"
  kubernetes_groups = ["restaurant-deployer"]

  tags = local.cd_tags
}

output "cd_role_arn" {
  value = aws_iam_role.cd.arn
}