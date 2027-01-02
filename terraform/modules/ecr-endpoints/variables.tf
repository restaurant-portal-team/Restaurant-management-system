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

variable "vpc_cidr_block" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "enable_vpc_endpoints" {
  type    = bool
  default = false
}

variable "cd_image_reader_role_arn" {
  description = "IAM role allowed to verify ECR image digests"
  type        = string
  default     = null
}

variable "repository_arns" {
  description = "ECR repository ARNs by component"
  type        = map(string)
}
