data "aws_subnet" "private" {
  for_each = toset(var.private_subnet_ids)

  id = each.value
}

locals {
  matching_subnet_ids = [
    for subnet in data.aws_subnet.private : subnet.id
    if cidrhost(subnet.cidr_block, 0) == cidrhost("${var.private_ip}/${split("/", subnet.cidr_block)[1]}", 0)
  ]
}

data "aws_ami" "ubuntu" {
  most_recent = true
  owners      = ["099720109477"]

  filter {
    name   = "name"
    values = ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]
  }

  filter {
    name   = "architecture"
    values = ["x86_64"]
  }

  filter {
    name   = "virtualization-type"
    values = ["hvm"]
  }
}

resource "aws_instance" "vault" {
  ami                         = data.aws_ami.ubuntu.id
  instance_type               = var.instance_type
  subnet_id                   = one(local.matching_subnet_ids)
  private_ip                  = var.private_ip
  associate_public_ip_address = false

  vpc_security_group_ids = [
    aws_security_group.vault.id
  ]

  iam_instance_profile = aws_iam_instance_profile.vault.name

  monitoring              = true
  ebs_optimized           = true
  disable_api_termination = true

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = var.root_volume_size
    encrypted             = true
    delete_on_termination = true

    tags = {
      Name      = "restaurant-${var.environment}-vault-root"
      Project   = var.project_name
      ManagedBy = "Terraform"
    }
  }

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [ami]

    precondition {
      condition     = length(local.matching_subnet_ids) == 1
      error_message = "Exactly one private subnet must contain the Vault address."
    }
  }

  depends_on = [
    aws_iam_role_policy.vault_kms,
    aws_iam_role_policy_attachment.ssm
  ]

  tags = {
    Name        = "restaurant-${var.environment}-vault"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "Vault"
  }
}
