resource "aws_security_group" "eks_auth" {
  name        = "${local.cluster_name}-auth-endpoint-sg"
  description = "Private EKS Auth endpoint security group"
  vpc_id      = var.vpc_id

  tags = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "eks_auth" {
  security_group_id = aws_security_group.eks_auth.id

  referenced_security_group_id = aws_eks_cluster.main.vpc_config[0].cluster_security_group_id

  description = "HTTPS from EKS cluster and worker nodes"
  ip_protocol = "tcp"
  from_port   = 443
  to_port     = 443
}

resource "aws_vpc_endpoint" "eks_auth" {
  vpc_id            = var.vpc_id
  service_name      = "com.amazonaws.${var.aws_region}.eks-auth"
  vpc_endpoint_type = "Interface"

  subnet_ids          = var.private_subnet_ids
  security_group_ids  = [aws_security_group.eks_auth.id]
  private_dns_enabled = true

  tags = merge(local.tags, {
    Name = "${local.cluster_name}-auth-endpoint"
  })
}