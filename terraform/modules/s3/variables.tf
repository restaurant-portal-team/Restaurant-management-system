variable "project_name" {
  description = "Name of the project"
  type        = string
}

variable "environment" {
  description = "Deployment environment"
  type        = string
}

variable "aws_region" {
  description = "AWS region"
  type        = string
}

variable "access_logs_bucket_name" {
  description = "Centralized S3 access logs destination bucket"
  type        = string
}

variable "image_upload_allowed_origins" {
  description = "Approved frontend origins for presigned image uploads"
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for origin in var.image_upload_allowed_origins :
      can(regex("^https?://[^/]+$", origin)) &&
      !strcontains(origin, "*")
    ])

    error_message = "Each origin must be an explicit HTTP or HTTPS origin without a wildcard."
  }
}