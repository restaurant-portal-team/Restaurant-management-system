resource "aws_iam_policy" "load_balancer_controller" {
  name        = "restaurant-${var.environment}-load-balancer-controller"
  description = "AWS Load Balancer Controller v3.6.3 permissions"

  policy = file("${path.module}/policies/aws-load-balancer-controller-v3.6.3.json")

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "LoadBalancerController"
  }
}

resource "aws_iam_role" "load_balancer_controller" {
  name = "restaurant-${var.environment}-load-balancer-controller-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "AllowLoadBalancerControllerPodIdentity"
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
            "aws:RequestTag/kubernetes-namespace"       = "kube-system"
            "aws:RequestTag/kubernetes-service-account" = "aws-load-balancer-controller"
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
    Component   = "LoadBalancerController"
  }
}

resource "aws_iam_role_policy_attachment" "load_balancer_controller" {
  role       = aws_iam_role.load_balancer_controller.name
  policy_arn = aws_iam_policy.load_balancer_controller.arn
}

resource "aws_eks_pod_identity_association" "load_balancer_controller" {
  cluster_name         = module.eks.cluster_name
  namespace            = "kube-system"
  service_account      = "aws-load-balancer-controller"
  role_arn             = aws_iam_role.load_balancer_controller.arn
  disable_session_tags = false

  depends_on = [
    aws_iam_role_policy_attachment.load_balancer_controller
  ]

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "LoadBalancerController"
  }
}