variable "project_name" {
  type = string
}

variable "environment" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "private_subnet_ids" {
  type = list(string)
}

variable "instance_class" {
  type    = string
  default = "db.t4g.micro"
}

variable "database_name" {
  type    = string
  default = "restaurant_prod"
}

variable "logs_kms_key_arn" {
  description = "Persistent KMS key for PostgreSQL logs and Performance Insights"
  type        = string
}
