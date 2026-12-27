data "aws_lb" "restaurant" {
  name = "restaurant-${var.environment}-alb"

  lifecycle {
    postcondition {
      condition = (
        self.internal &&
        self.load_balancer_type == "application" &&
        self.vpc_id == module.vpc.vpc_id &&
        toset(self.security_groups) == toset([aws_security_group.private_alb.id])
      )

      error_message = "Unexpected private ALB configuration."
    }
  }
}