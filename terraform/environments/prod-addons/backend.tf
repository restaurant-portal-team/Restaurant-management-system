terraform {
  backend "s3" {
    bucket       = "restaurant-web-tf-state"
    key          = "environments/prod-addons/terraform.tfstate"
    region       = "us-east-2"
    encrypt      = true
    use_lockfile = true
  }
}