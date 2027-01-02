data "terraform_remote_state" "prod" {
  backend = "s3"

  config = {
    bucket = "restaurant-web-tf-state"
    key    = "environments/prod/terraform.tfstate"
    region = "us-east-2"
  }
}

provider "helm" {
  kubernetes = {
    host                   = data.terraform_remote_state.prod.outputs.eks_cluster_endpoint
    cluster_ca_certificate = base64decode(data.terraform_remote_state.prod.outputs.eks_cluster_ca_data)

    # A short-lived token of the current AWS identity; no kubeconfig and no stored credential.
    exec = {
      api_version = "client.authentication.k8s.io/v1beta1"
      command     = "aws"
      args        = ["eks", "get-token", "--region", "us-east-2", "--cluster-name", data.terraform_remote_state.prod.outputs.eks_cluster_name]
    }
  }
}

resource "helm_release" "load_balancer_controller" {
  name       = "aws-load-balancer-controller"
  namespace  = "kube-system"
  repository = "https://aws.github.io/eks-charts"
  chart      = "aws-load-balancer-controller"
  version    = "3.6.3"

  atomic          = true
  cleanup_on_fail = true
  wait            = true
  timeout         = 600
  max_history     = 3

  values = [
    yamlencode({
      clusterName = data.terraform_remote_state.prod.outputs.eks_cluster_name

      region = "us-east-2"
      vpcId  = data.terraform_remote_state.prod.outputs.vpc_id

      replicaCount = 2

      serviceAccount = {
        create = true
        name   = "aws-load-balancer-controller"
      }

      enableServiceMutatorWebhook = false

      resources = {
        requests = {
          cpu    = "100m"
          memory = "128Mi"
        }

        limits = {
          memory = "512Mi"
        }
      }
    })
  ]
}