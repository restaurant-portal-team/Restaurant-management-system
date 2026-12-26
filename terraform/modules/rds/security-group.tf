resource "aws_security_group" "database" {
  name        = "restaurant-${var.environment}-rds-sg"
  description = "Security group for private PostgreSQL database"
  vpc_id      = var.vpc_id

  tags = {
    Name        = "restaurant-${var.environment}-rds-sg"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "PostgreSQL"
  }
}