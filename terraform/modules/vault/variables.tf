variable "project_name" {
  type = string
}

variable "environment" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "vpc_cidr" {
  type = string
}

variable "private_subnet_ids" {
  description = "Private subnets; the one that contains private_ip is used"
  type        = list(string)
}

variable "private_ip" {
  type = string
}

variable "instance_type" {
  type    = string
  default = "t3.small"
}

variable "root_volume_size" {
  type    = number
  default = 20
}

variable "kms_key_arn" {
  description = "Auto-unseal key"
  type        = string
}
