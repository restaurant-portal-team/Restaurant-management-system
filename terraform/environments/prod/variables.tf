variable "aws_region" {
  description = "AWS deployment region"
  type        = string
}

variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Deployment environment"
  type        = string
}

variable "vpc_cidr" {
  description = "IPv4 CIDR block for the VPC"
  type        = string
}

variable "public_subnets" {
  description = "Public subnet configurations"
  type = map(object({
    cidr_block        = string
    availability_zone = string
  }))
}

variable "private_subnets" {
  description = "Private subnet configurations"
  type = map(object({
    cidr_block        = string
    availability_zone = string
  }))
}

variable "enable_nat_gateway" {
  description = "Enable NAT Gateway"
  type        = bool
  default     = false
}

variable "image_upload_allowed_origins" {
  description = "Approved frontend origins for image uploads"
  type        = set(string)
  default     = []
}

variable "enable_ecr_vpc_endpoints" {
  description = "Enable private ECR interface endpoints"
  type        = bool
  default     = true
}

variable "eks_admin_cidrs" {
  description = "Approved public IPv4 addresses for EKS administration"
  type        = list(string)
}