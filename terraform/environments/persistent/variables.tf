# Values come from the prod variable files, so both roots always use the same settings.

variable "aws_region" {
  type = string
}

variable "project_name" {
  type = string
}

variable "environment" {
  type = string
}

