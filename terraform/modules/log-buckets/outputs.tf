output "access_logs_bucket_name" {
  value = aws_s3_bucket.access_logs.id
}

output "flow_logs_bucket_arn" {
  value = aws_s3_bucket.flow_logs.arn
}
