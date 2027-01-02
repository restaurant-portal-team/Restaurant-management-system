variable "project_name" {
  type = string
}

variable "environment" {
  type = string
}

variable "aws_region" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "kubernetes_version" {
  type    = string
  default = "1.37"
}

variable "admin_user_name" {
  type = string
}

variable "admin_cidrs" {
  type = list(string)

  validation {
    condition = length(var.admin_cidrs) > 0 && alltrue([
      for cidr in var.admin_cidrs :
      can(cidrnetmask(cidr)) && endswith(cidr, "/32")
    ])

    error_message = "Only individual IPv4 /32 administrator addresses are allowed."
  }
}

variable "node_instance_type" {
  type    = string
  default = "m7i-flex.large"
}

variable "kms_key_arn" {
  description = "Persistent KMS key for Kubernetes secrets and control plane logs"
  type        = string
}
