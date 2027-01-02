resource "aws_ecr_repository" "images" {
  for_each = toset(["frontend", "backend"])

  name                 = "restaurant-${var.environment}-${each.key}"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = false

  encryption_configuration {
    encryption_type = "KMS"
  }

  image_scanning_configuration {
    scan_on_push = true
  }


  tags = {
    Name        = "restaurant-${var.environment}-${each.key}"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = each.key
  }

  lifecycle {
    prevent_destroy = true
  }
}
