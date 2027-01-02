data "terraform_remote_state" "persistent" {
  backend = "s3"

  config = {
    bucket = "restaurant-web-tf-state"
    key    = "environments/persistent/terraform.tfstate"
    region = var.aws_region
  }
}

locals {
  persistent = data.terraform_remote_state.persistent.outputs
}

data "aws_caller_identity" "current" {}
