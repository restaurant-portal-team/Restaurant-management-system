output "repository_urls" {
  value = {
    for name, repository in aws_ecr_repository.images :
    name => repository.repository_url
  }
}

output "repository_arns" {
  value = {
    for name, repository in aws_ecr_repository.images :
    name => repository.arn
  }
}

output "vpc_endpoint_ids" {
  value = {
    for name, endpoint in aws_vpc_endpoint.ecr :
    name => endpoint.id
  }
}