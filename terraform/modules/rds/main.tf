locals {
  identifier = "restaurant-${var.environment}-postgres"
}

resource "aws_db_subnet_group" "database" {
  name        = "restaurant-${var.environment}-db-subnets"
  description = "Private subnets for PostgreSQL"
  subnet_ids  = var.private_subnet_ids

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
  }
}

resource "aws_cloudwatch_log_group" "database" {
  for_each = toset(["postgresql", "upgrade"])

  name              = "/aws/rds/instance/${local.identifier}/${each.key}"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.database_logs.arn

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "DatabaseLogs"
  }
}

resource "aws_db_instance" "postgres" {
  #checkov:skip=CKV_AWS_157:Initial cost-controlled Single-AZ deployment; Multi-AZ required when high availability is needed.
  #checkov:skip=CKV_AWS_161:Vault-managed database credentials are used; IAM authentication introduces additional memory overhead.
  identifier = local.identifier

  engine         = "postgres"
  engine_version = "17"
  instance_class = var.instance_class

  db_name  = var.database_name
  username = "restaurant_admin"
  port     = 5432

  manage_master_user_password = true

  allocated_storage     = 20
  max_allocated_storage = 40
  storage_type          = "gp3"
  storage_encrypted     = true

  multi_az            = false
  publicly_accessible = false

  db_subnet_group_name   = aws_db_subnet_group.database.name
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.postgres.name

  # Reduced due to AWS Free Plan restriction.
  backup_retention_period = 1
  backup_window           = "21:00-21:30"
  maintenance_window      = "sun:22:00-sun:22:30"

  auto_minor_version_upgrade  = true
  allow_major_version_upgrade = false
  apply_immediately           = false

  engine_lifecycle_support = "open-source-rds-extended-support-disabled"

  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${local.identifier}-final"
  copy_tags_to_snapshot     = true

  monitoring_interval = 60
  monitoring_role_arn = aws_iam_role.enhanced_monitoring.arn

  database_insights_mode                = "standard"
  performance_insights_enabled          = true
  performance_insights_retention_period = 7
  performance_insights_kms_key_id       = aws_kms_key.database_logs.arn

  iam_database_authentication_enabled = false

  enabled_cloudwatch_logs_exports = [
    "postgresql",
    "upgrade"
  ]

  depends_on = [
    aws_cloudwatch_log_group.database,
    aws_iam_role_policy_attachment.enhanced_monitoring
  ]

  tags = {
    Name        = local.identifier
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "PostgreSQL"
  }
}