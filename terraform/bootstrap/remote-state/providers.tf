provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "RestaurantManagementSystem"
      Environment = "shared"
      ManagedBy   = "Terraform"
      Component   = "RemoteState"
    }
  }
}