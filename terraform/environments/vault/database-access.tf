resource "aws_vpc_security_group_egress_rule" "vault_to_rds" {
  security_group_id = module.vault.security_group_id

  referenced_security_group_id = data.terraform_remote_state.network.outputs.rds_security_group_id

  description = "Allow Vault to connect to private PostgreSQL"
  ip_protocol = "tcp"
  from_port   = 5432
  to_port     = 5432
}

resource "aws_vpc_security_group_ingress_rule" "rds_from_vault" {
  security_group_id = data.terraform_remote_state.network.outputs.rds_security_group_id

  referenced_security_group_id = module.vault.security_group_id

  description = "Allow PostgreSQL access from Vault server"
  ip_protocol = "tcp"
  from_port   = 5432
  to_port     = 5432
}