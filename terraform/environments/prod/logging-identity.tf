resource "aws_cloudwatch_log_group" "application_security" {
  name              = "/restaurant/${var.environment}/application-security"
  retention_in_days = 14

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "SecurityLogging"
  }
}