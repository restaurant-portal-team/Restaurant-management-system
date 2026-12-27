variable "aws_region" {
  description = "AWS region for the remote state infrastructure."
  type        = string
  default     = "us-east-2"

  validation {
    condition     = var.aws_region == "us-east-2"
    error_message = "The approved AWS region is us-east-2."
  }
}

variable "state_bucket_name" {
  description = "Globally unique S3 bucket name for Terraform remote state."
  type        = string
  nullable    = false

  validation {
    condition = (
      length(var.state_bucket_name) >= 3 &&
      length(var.state_bucket_name) <= 63 &&
      can(regex("^[a-z0-9][a-z0-9-]*[a-z0-9]$", var.state_bucket_name))
    )
    error_message = "Use 3-63 lowercase letters, numbers, or hyphens, starting and ending with a letter or number."
  }
}

variable "noncurrent_version_retention_days" {
  description = "Number of days to retain noncurrent Terraform state object versions."
  type        = number
  default     = 30

  validation {
    condition = (
      var.noncurrent_version_retention_days >= 30 &&
      floor(var.noncurrent_version_retention_days) == var.noncurrent_version_retention_days
    )
    error_message = "Retention must be a whole number of at least 30 days."
  }
}