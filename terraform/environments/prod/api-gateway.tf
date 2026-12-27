variable "preview_allowed_ipv4_addresses" {
  description = "Public IPv4 addresses authorized for restricted preview"
  type        = set(string)
  default     = []

  validation {
    condition = alltrue([
      for ip in var.preview_allowed_ipv4_addresses :
      can(cidrnetmask("${ip}/32")) &&
      try(cidrhost("${ip}/32", 0) == ip, false)
    ])
    error_message = "Provide valid IPv4 addresses without CIDR suffixes."
  }
}

locals {
  gateway_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "APIGateway"
  }
}

data "aws_lb_listener" "restaurant_http" {
  load_balancer_arn = data.aws_lb.restaurant.arn
  port              = 80

  lifecycle {
    postcondition {
      condition     = self.protocol == "HTTP"
      error_message = "Unexpected ALB listener protocol."
    }
  }
}

# Dedicated VPC Link security group

resource "aws_security_group" "api_vpc_link" {
  name        = "restaurant-${var.environment}-api-vpc-link"
  description = "Private API Gateway VPC Link"
  vpc_id      = module.vpc.vpc_id

  tags = merge(local.gateway_tags, {
    Name = "restaurant-${var.environment}-api-vpc-link"
  })
}

resource "aws_vpc_security_group_egress_rule" "api_to_alb" {
  security_group_id            = aws_security_group.api_vpc_link.id
  referenced_security_group_id = aws_security_group.private_alb.id

  description = "Allow API Gateway VPC Link to private ALB"
  ip_protocol = "tcp"
  from_port   = 80
  to_port     = 80
}

resource "aws_vpc_security_group_ingress_rule" "alb_from_api" {
  security_group_id            = aws_security_group.private_alb.id
  referenced_security_group_id = aws_security_group.api_vpc_link.id

  description = "Allow private ALB traffic from API Gateway VPC Link"
  ip_protocol = "tcp"
  from_port   = 80
  to_port     = 80
}

resource "aws_apigatewayv2_vpc_link" "restaurant" {
  name               = "restaurant-${var.environment}-vpc-link"
  subnet_ids         = module.vpc.private_subnet_ids
  security_group_ids = [aws_security_group.api_vpc_link.id]

  tags = local.gateway_tags
}

# HTTP API

resource "aws_apigatewayv2_api" "restaurant" {
  name          = "restaurant-${var.environment}-api"
  protocol_type = "HTTP"

  tags = local.gateway_tags
}

resource "aws_apigatewayv2_integration" "restaurant" {
  api_id = aws_apigatewayv2_api.restaurant.id

  integration_type   = "HTTP_PROXY"
  integration_method = "ANY"
  integration_uri    = data.aws_lb_listener.restaurant_http.arn

  connection_type = "VPC_LINK"
  connection_id   = aws_apigatewayv2_vpc_link.restaurant.id

  payload_format_version = "1.0"
  timeout_milliseconds   = 30000

  request_parameters = {
    "overwrite:path" = "$request.path"
  }

  depends_on = [
    aws_vpc_security_group_ingress_rule.alb_from_api,
    aws_vpc_security_group_egress_rule.api_to_alb
  ]
}

# Restricted preview authorizer

resource "aws_cloudwatch_log_group" "preview_authorizer" {
  name              = "/aws/lambda/restaurant-${var.environment}-preview-authorizer"
  retention_in_days = 14

  tags = local.gateway_tags
}

resource "aws_iam_role" "preview_authorizer" {
  name = "restaurant-${var.environment}-preview-authorizer-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = "lambda.amazonaws.com"
      }
      Action = "sts:AssumeRole"
    }]
  })

  tags = local.gateway_tags
}

resource "aws_iam_role_policy" "preview_authorizer_logs" {
  name = "WriteAuthorizerLogs"
  role = aws_iam_role.preview_authorizer.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [{
      Effect = "Allow"

      Action = [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ]

      Resource = "${aws_cloudwatch_log_group.preview_authorizer.arn}:*"
    }]
  })
}

data "archive_file" "preview_authorizer" {
  type                    = "zip"
  output_path             = "${path.module}/.terraform/preview-authorizer.zip"
  source_content_filename = "index.js"

  source_content = <<-JS
    const { isIP } = require('node:net');

    exports.handler = async (event) => {
      try {
        const sourceIp = event?.requestContext?.http?.sourceIp;
        const allowed = JSON.parse(
          process.env.ALLOWED_IPV4_JSON || '[]'
        );

        const authorized =
          event?.version === '2.0' &&
          event?.type === 'REQUEST' &&
          typeof sourceIp === 'string' &&
          isIP(sourceIp) === 4 &&
          Array.isArray(allowed) &&
          allowed.includes(sourceIp);

        return { isAuthorized: authorized };
      } catch {
        return { isAuthorized: false };
      }
    };
  JS
}

resource "aws_lambda_function" "preview_authorizer" {
  function_name = "restaurant-${var.environment}-preview-authorizer"

  role    = aws_iam_role.preview_authorizer.arn
  runtime = "nodejs24.x"
  handler = "index.handler"

  filename         = data.archive_file.preview_authorizer.output_path
  source_code_hash = data.archive_file.preview_authorizer.output_base64sha256

  memory_size = 128
  timeout     = 3

  environment {
    variables = {
      ALLOWED_IPV4_JSON = jsonencode(
        sort(tolist(var.preview_allowed_ipv4_addresses))
      )
    }
  }

  depends_on = [
    aws_iam_role_policy.preview_authorizer_logs
  ]

  tags = local.gateway_tags
}

resource "aws_apigatewayv2_authorizer" "preview" {
  api_id = aws_apigatewayv2_api.restaurant.id
  name   = "restricted-preview"

  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.preview_authorizer.invoke_arn
  authorizer_payload_format_version = "2.0"
  authorizer_result_ttl_in_seconds  = 0
  enable_simple_responses           = true
}

resource "aws_lambda_permission" "api_authorizer" {
  statement_id  = "AllowRestaurantAPIGatewayAuthorizer"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.preview_authorizer.function_name
  principal     = "apigateway.amazonaws.com"

  source_arn = "${aws_apigatewayv2_api.restaurant.execution_arn}/authorizers/${aws_apigatewayv2_authorizer.preview.id}"
}

# All application paths require the authorizer.

resource "aws_apigatewayv2_route" "restaurant" {
  api_id    = aws_apigatewayv2_api.restaurant.id
  route_key = "$default"

  target = "integrations/${aws_apigatewayv2_integration.restaurant.id}"

  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.preview.id
}

# Access logs without cookies, tokens or request bodies.

resource "aws_cloudwatch_log_group" "api_gateway" {
  name              = "/aws/apigateway/restaurant-${var.environment}"
  retention_in_days = 30

  tags = local.gateway_tags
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

  depends_on = [
    aws_apigatewayv2_route.restaurant,
    aws_lambda_permission.api_authorizer
  ]

  tags = local.gateway_tags
}

output "api_gateway_url" {
  value = aws_apigatewayv2_api.restaurant.api_endpoint
}