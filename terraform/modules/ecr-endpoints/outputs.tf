output "vpc_endpoint_ids" {
  value = {
    for name, endpoint in aws_vpc_endpoint.ecr :
    name => endpoint.id
  }
}
