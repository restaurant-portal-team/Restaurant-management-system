resource "aws_vpc_security_group_ingress_rule" "rds_from_eks" {
  security_group_id            = module.rds.db_security_group_id
  referenced_security_group_id = module.eks.cluster_security_group_id

  description = "Allow PostgreSQL from EKS workloads"
  ip_protocol = "tcp"
  from_port   = 5432
  to_port     = 5432
}