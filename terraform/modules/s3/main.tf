data "aws_caller_identity" "current" {}

locals {
  buckets = {
    public  = "public-images"
    private = "private-images"
  }
}

resource "aws_s3_bucket" "images" {
  #checkov:skip=CKV2_AWS_62:Image processing is application-confirmation based; event notifications are not required.
  #checkov:skip=CKV_AWS_144:Approved single-region deployment; cross-region replication is not required.
  #checkov:skip=CKV_AWS_145:SSE-S3 encryption is used for application image storage.
  for_each = local.buckets

  bucket        = "restaurant-${var.environment}-${each.value}-${data.aws_caller_identity.current.account_id}-${var.aws_region}"
  force_destroy = false

  lifecycle {
    prevent_destroy = true
  }

  tags = {
    Name        = "restaurant-${var.environment}-${each.value}"
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "ApplicationStorage"
  }
}

resource "aws_s3_bucket_public_access_block" "private_images" {
  bucket = aws_s3_bucket.images["private"].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_public_access_block" "public_images" {
  #checkov:skip=CKV_AWS_54:Public read is intentionally allowed only for published dish and logo image prefixes.
  #checkov:skip=CKV_AWS_56:Published restaurant images require anonymous GET access.
  bucket = aws_s3_bucket.images["public"].id

  block_public_acls       = true
  block_public_policy     = false
  ignore_public_acls      = true
  restrict_public_buckets = false
}

resource "aws_s3_bucket_ownership_controls" "images" {
  for_each = aws_s3_bucket.images

  bucket = each.value.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_versioning" "images" {
  for_each = aws_s3_bucket.images

  bucket = each.value.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "images" {
  for_each = aws_s3_bucket.images

  bucket = each.value.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}