data "terraform_remote_state" "network" {
  backend = "s3"

  config = {
    bucket = "restaurant-web-tf-state"
    key    = "environments/prod/terraform.tfstate"
    region = var.aws_region
  }
}

module "vault" {
  source = "../../modules/vault"

  project_name     = var.project_name
  environment      = var.environment
  vpc_id           = data.terraform_remote_state.network.outputs.vpc_id
  vpc_cidr         = data.terraform_remote_state.network.outputs.vpc_cidr_block
  subnet_id        = data.terraform_remote_state.network.outputs.private_subnet_ids[0]
  private_ip       = var.private_ip
  instance_type    = var.instance_type
  root_volume_size = var.root_volume_size
}