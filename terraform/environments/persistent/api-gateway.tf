locals {
  gateway_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "APIGateway"
  }
}

# The API ID defines the public URL. Other resources read it from the outputs of this root.
resource "aws_apigatewayv2_api" "restaurant" {
  name          = "restaurant-${var.environment}-api"
  protocol_type = "HTTP"

  tags = local.gateway_tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_apigatewayv2_stage" "restaurant" {
  api_id      = aws_apigatewayv2_api.restaurant.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 40
    throttling_rate_limit  = 20
  }

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_gateway.arn

    format = jsonencode({
      requestId = "$context.requestId"
      sourceIp  = "$context.identity.sourceIp"
      method    = "$context.httpMethod"
      route     = "$context.routeKey"
      status    = "$context.status"
      timestamp = "$context.requestTime"
      bytes     = "$context.responseLength"
    })
  }

  tags = local.gateway_tags

  lifecycle {
    prevent_destroy = true
  }
}

# Access logs without cookies, tokens or request bodies.
resource "aws_cloudwatch_log_group" "api_gateway" {
  name              = "/aws/apigateway/restaurant-${var.environment}"
  retention_in_days = 30

  tags = local.gateway_tags
}

resource "aws_cloudwatch_log_group" "preview_authorizer" {
  name              = "/aws/lambda/restaurant-${var.environment}-preview-authorizer"
  retention_in_days = 14

  tags = local.gateway_tags
}
