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

resource "aws_sqs_queue" "security_alerts" {
  name                       = "restaurant-${var.environment}-security-alerts"
  visibility_timeout_seconds = 120
  message_retention_seconds  = 604800
  receive_wait_time_seconds  = 10
  sqs_managed_sse_enabled    = true

  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.security_dlq.arn
    maxReceiveCount     = 5
  })

  lifecycle {
    prevent_destroy = true
  }
}

data "aws_caller_identity" "security_alerts" {}

resource "aws_sqs_queue" "security_dlq" {
  name                      = "restaurant-${var.environment}-security-dlq"
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "security_ingest_dlq" {
  name                      = "restaurant-${var.environment}-security-ingest-dlq"
  message_retention_seconds = 345600
  sqs_managed_sse_enabled   = true
}

resource "aws_iam_role" "security_router" {
  name = "restaurant-${var.environment}-security-router-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"
        Principal = {
          Service = "lambda.amazonaws.com"
        }
        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "security_router" {
  name = "ProcessRestaurantSecurityEvents"
  role = aws_iam_role.security_router.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Action = [
          "logs:CreateLogStream",
          "logs:PutLogEvents"
        ]

        Resource = "${aws_cloudwatch_log_group.application_security.arn}:*"
      },
      {
        Effect = "Allow"
        Action = "sqs:SendMessage"

        Resource = [
          aws_sqs_queue.security_alerts.arn,
          aws_sqs_queue.security_ingest_dlq.arn
        ]
      }
    ]
  })
}

data "archive_file" "security_router" {
  type        = "zip"
  source_file = "${path.module}/../prod/security/security_router.py"
  output_path = "${path.module}/security/security-router.zip"
}

resource "aws_lambda_function" "security_router" {
  function_name = "restaurant-${var.environment}-security-router"
  role          = aws_iam_role.security_router.arn

  runtime = "python3.13"
  handler = "security_router.handler"

  filename         = data.archive_file.security_router.output_path
  source_code_hash = data.archive_file.security_router.output_base64sha256

  memory_size = 128
  timeout     = 30

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.application_security.name
  }

  dead_letter_config {
    target_arn = aws_sqs_queue.security_ingest_dlq.arn
  }

  environment {
    variables = {
      SOURCE_LOG_GROUP = aws_cloudwatch_log_group.api_gateway.name
      QUEUE_URL        = aws_sqs_queue.security_alerts.url
    }
  }

  depends_on = [
    aws_iam_role_policy.security_router
  ]
}

resource "aws_lambda_permission" "security_router" {
  statement_id  = "AllowApiGatewaySecurityLogs"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.security_router.function_name
  principal     = "logs.amazonaws.com"

  source_account = data.aws_caller_identity.security_alerts.account_id
  source_arn     = "${aws_cloudwatch_log_group.api_gateway.arn}:*"
}

resource "aws_cloudwatch_log_subscription_filter" "security_events" {
  name            = "restaurant-security-events"
  log_group_name  = aws_cloudwatch_log_group.api_gateway.name
  destination_arn = aws_lambda_function.security_router.arn

  filter_pattern = "{ ($.status = \"401\") || ($.status = \"403\") || ($.status = \"429\") }"

  depends_on = [
    aws_lambda_permission.security_router
  ]
}

output "security_alerts_queue_url" {
  value = aws_sqs_queue.security_alerts.url
}

resource "aws_iam_role" "n8n_security_reader" {
  name                 = "restaurant-${var.environment}-n8n-security-reader"
  max_session_duration = 14400

  assume_role_policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Principal = {
          AWS = "arn:aws:iam::${data.aws_caller_identity.security_alerts.account_id}:user/aws-test-user"
        }

        Action = "sts:AssumeRole"
      }
    ]
  })
}

resource "aws_iam_role_policy" "n8n_security_reader" {
  name = "ConsumeRestaurantSecurityAlerts"
  role = aws_iam_role.n8n_security_reader.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Effect = "Allow"

        Action = [
          "sqs:ReceiveMessage",
          "sqs:DeleteMessage",
          "sqs:ChangeMessageVisibility",
          "sqs:GetQueueAttributes",
          "sqs:GetQueueUrl"
        ]

        Resource = aws_sqs_queue.security_alerts.arn
      }
    ]
  })
}
