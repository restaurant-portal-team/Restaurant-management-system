output "public_bucket_name" {
  value = aws_s3_bucket.images["public"].id
}

output "public_bucket_arn" {
  value = aws_s3_bucket.images["public"].arn
}

output "private_bucket_name" {
  value = aws_s3_bucket.images["private"].id
}

output "private_bucket_arn" {
  value = aws_s3_bucket.images["private"].arn
}

output "application_images_policy_arn" {
  value = aws_iam_policy.application_images.arn
}