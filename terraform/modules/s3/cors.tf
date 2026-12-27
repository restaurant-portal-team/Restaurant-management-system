resource "aws_s3_bucket_cors_configuration" "private_images" {
  count = length(var.image_upload_allowed_origins) > 0 ? 1 : 0

  bucket = aws_s3_bucket.images["private"].id

  cors_rule {
    allowed_origins = sort(tolist(var.image_upload_allowed_origins))
    allowed_methods = ["POST", "GET", "HEAD"]
    allowed_headers = ["Content-Type", "x-amz-*"]
    max_age_seconds = 300
  }
}