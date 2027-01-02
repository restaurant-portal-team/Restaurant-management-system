# The load balancer exists before the cluster workloads. The controller in the cluster only registers the
# frontend pods through a TargetGroupBinding.
resource "aws_lb" "restaurant" {
  #checkov:skip=CKV_AWS_91:API Gateway access logs already record every request; this load balancer has no other client.
  #checkov:skip=CKV_AWS_150:The environment is removed and rebuilt through scripts/restonex.ps1.
  #checkov:skip=CKV2_AWS_20:Private traffic from the VPC Link only; public TLS ends at API Gateway.
  name               = "restaurant-${var.environment}-alb"
  load_balancer_type = "application"
  internal           = true
  ip_address_type    = "ipv4"
  subnets            = module.vpc.private_subnet_ids
  security_groups    = [aws_security_group.private_alb.id]

  drop_invalid_header_fields = true
  desync_mitigation_mode     = "defensive"

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "PrivateALB"
  }
}

resource "aws_lb_target_group" "frontend" {
  #checkov:skip=CKV_AWS_378:Private traffic between the load balancer and the frontend pods.
  name        = "restaurant-${var.environment}-frontend"
  vpc_id      = module.vpc.vpc_id
  target_type = "ip"
  protocol    = "HTTP"
  port        = 8080

  health_check {
    path                = "/healthz"
    port                = "traffic-port"
    protocol            = "HTTP"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 2
    matcher             = "200"
  }

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "PrivateALB"
  }
}

resource "aws_lb_listener" "restaurant_http" {
  #checkov:skip=CKV_AWS_2:Private traffic from the VPC Link only; public TLS ends at API Gateway.
  #checkov:skip=CKV_AWS_103:Private traffic from the VPC Link only; public TLS ends at API Gateway.
  load_balancer_arn = aws_lb.restaurant.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.frontend.arn
  }
}

output "frontend_target_group_arn" {
  value = aws_lb_target_group.frontend.arn
}
