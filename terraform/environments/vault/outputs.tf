output "vault_instance_id" {
  value = module.vault.instance_id
}

output "vault_private_ip" {
  value = module.vault.private_ip
}

output "vault_security_group_id" {
  value = module.vault.security_group_id
}

output "vault_kms_key_id" {
  value = local.persistent.vault_kms_key_id
}

output "vault_kms_key_arn" {
  value = local.persistent.vault_kms_key_arn
}

output "vault_iam_role_arn" {
  value = module.vault.iam_role_arn
}

output "ansible_transfer_bucket_name" {
  description = "Ansible SSM transfer bucket name"
  value       = module.vault.ansible_transfer_bucket_name
}

