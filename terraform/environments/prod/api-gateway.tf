locals {
  gateway_tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "APIGateway"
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

resource "aws_apigatewayv2_integration" "restaurant" {
  api_id = local.persistent.api_id

  integration_type   = "HTTP_PROXY"
  integration_method = "ANY"
  integration_uri    = aws_lb_listener.restaurant_http.arn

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

# Single route to the private load balancer.

resource "aws_apigatewayv2_route" "restaurant" {
  api_id    = local.persistent.api_id
  route_key = "$default"

  target = "integrations/${aws_apigatewayv2_integration.restaurant.id}"

  authorization_type = "NONE"
}

output "api_gateway_url" {
  value = local.persistent.api_endpoint
}
