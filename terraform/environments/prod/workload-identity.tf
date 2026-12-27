data "aws_eks_cluster" "workload" {
  name = module.eks.cluster_name
}

resource "aws_iam_role" "backend" {
  name = "restaurant-${var.environment}-backend-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "AllowBackendPodIdentity"
        Effect = "Allow"

        Principal = {
          Service = "pods.eks.amazonaws.com"
        }

        Action = [
          "sts:AssumeRole",
          "sts:TagSession"
        ]

        Condition = {
          StringEquals = {
            "aws:RequestTag/kubernetes-namespace"       = "restaurant-prod"
            "aws:RequestTag/kubernetes-service-account" = "restaurant-backend"
            "aws:RequestTag/eks-cluster-arn"            = data.aws_eks_cluster.workload.arn
          }
        }
      }
    ]
  })

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "BackendWorkload"
  }
}

resource "aws_iam_role_policy_attachment" "backend_images" {
  role       = aws_iam_role.backend.name
  policy_arn = module.s3.application_images_policy_arn
}

resource "aws_eks_pod_identity_association" "backend" {
  cluster_name         = module.eks.cluster_name
  namespace            = "restaurant-prod"
  service_account      = "restaurant-backend"
  role_arn             = aws_iam_role.backend.arn
  disable_session_tags = false

  depends_on = [
    aws_iam_role_policy_attachment.backend_images
  ]

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}