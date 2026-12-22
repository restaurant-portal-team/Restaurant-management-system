output "instance_id" {
  value = aws_instance.vault.id
}

output "private_ip" {
  value = aws_instance.vault.private_ip
}

output "security_group_id" {
  value = aws_security_group.vault.id
}

output "kms_key_id" {
  value = aws_kms_key.vault.key_id
}

output "kms_key_arn" {
  value = aws_kms_key.vault.arn
}

output "iam_role_arn" {
  value = aws_iam_role.vault.arn
}

output "ansible_transfer_bucket_name" {
  description = "Private S3 bucket for Ansible SSM file transfers"
  value       = aws_s3_bucket.ansible_transfer.id
}