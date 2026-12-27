resource "aws_codebuild_project" "cd" {
  name           = local.cd_name
  description    = "Controlled restaurant EKS deployment"
  service_role   = aws_iam_role.cd.arn
  build_timeout  = 30
  queued_timeout = 15

  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  environment {
    compute_type                = "BUILD_GENERAL1_SMALL"
    image                       = "aws/codebuild/standard:7.0"
    type                        = "LINUX_CONTAINER"
    image_pull_credentials_type = "CODEBUILD"
    privileged_mode             = false
  }

  source {
    type = "NO_SOURCE"

    buildspec = yamlencode({
      version = "0.2"

      phases = {
        build = {
          commands = [
            "python3 -u - <<'PY'\n${file("${path.module}/cd/deploy.py")}\nPY"
          ]
        }
      }
    })
  }

  vpc_config {
    vpc_id = module.vpc.vpc_id

    subnets = module.vpc.private_subnet_ids

    security_group_ids = [
      aws_security_group.cd.id
    ]
  }

  logs_config {
    cloudwatch_logs {
      status      = "ENABLED"
      group_name  = aws_cloudwatch_log_group.cd.name
      stream_name = "deployment"
    }
  }

  depends_on = [
    aws_iam_role_policy.cd,
    aws_eks_access_entry.cd,
    aws_vpc_security_group_ingress_rule.eks_from_cd,
    aws_vpc_security_group_egress_rule.cd_https
  ]

  tags = local.cd_tags
}

output "cd_project_name" {
  value = aws_codebuild_project.cd.name
}