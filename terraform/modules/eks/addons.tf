resource "aws_eks_addon" "pod_identity_agent" {
  cluster_name = aws_eks_cluster.main.name
  addon_name   = "eks-pod-identity-agent"

  tags = local.tags
}

resource "aws_eks_addon" "vpc_cni" {
  cluster_name = aws_eks_cluster.main.name
  addon_name   = "vpc-cni"

  pod_identity_association {
    role_arn        = aws_iam_role.cni.arn
    service_account = "aws-node"
  }

  depends_on = [
    aws_iam_role_policy_attachment.cni,
    aws_eks_addon.pod_identity_agent
  ]

  tags = local.tags
}

resource "aws_eks_addon" "system" {
  for_each = toset([
    "coredns",
    "kube-proxy"
  ])

  cluster_name = aws_eks_cluster.main.name
  addon_name   = each.key

  depends_on = [
    aws_eks_node_group.main
  ]

  tags = local.tags
}