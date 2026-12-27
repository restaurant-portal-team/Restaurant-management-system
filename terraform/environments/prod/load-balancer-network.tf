resource "aws_security_group" "private_alb" {
  name        = "restaurant-${var.environment}-private-alb"
  description = "Private ALB for CloudFront VPC origin"
  vpc_id      = module.vpc.vpc_id

  tags = {
    Name        = "restaurant-${var.environment}-private-alb"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "PrivateALB"
  }
}

resource "aws_vpc_security_group_egress_rule" "alb_to_frontend" {
  security_group_id            = aws_security_group.private_alb.id
  referenced_security_group_id = module.eks.cluster_security_group_id

  description = "Allow traffic to frontend pods"
  ip_protocol = "tcp"
  from_port   = 8080
  to_port     = 8080
}

resource "aws_vpc_security_group_ingress_rule" "frontend_from_alb" {
  security_group_id            = module.eks.cluster_security_group_id
  referenced_security_group_id = aws_security_group.private_alb.id

  description = "Allow private ALB to frontend pods"
  ip_protocol = "tcp"
  from_port   = 8080
  to_port     = 8080
}

output "private_alb_security_group_id" {
  value = aws_security_group.private_alb.id
}