resource "aws_security_group" "vault" {
  name        = "restaurant-${var.environment}-vault-sg"
  description = "Security group for private Vault server"
  vpc_id      = var.vpc_id

  tags = {
    Name        = "restaurant-${var.environment}-vault-sg"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}

resource "aws_vpc_security_group_ingress_rule" "vault_api" {
  security_group_id = aws_security_group.vault.id
  description       = "Vault API from project VPC"
  cidr_ipv4         = var.vpc_cidr
  from_port         = 8200
  to_port           = 8200
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.vault.id
  description       = "HTTPS for AWS APIs and package repositories"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}