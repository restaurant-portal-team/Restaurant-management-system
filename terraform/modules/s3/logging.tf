resource "aws_s3_bucket_logging" "images" {
  for_each = aws_s3_bucket.images

  bucket        = each.value.id
  target_bucket = var.access_logs_bucket_name
  target_prefix = "${local.buckets[each.key]}/"

  depends_on = [
    aws_s3_bucket_policy.images
  ]
}