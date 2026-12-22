resource "aws_s3_bucket" "ansible_transfer" {
  #checkov:skip=CKV_AWS_144:Temporary transfer bucket does not require cross-region replication.
  #checkov:skip=CKV_AWS_145:SSE-S3 is sufficient for temporary transfer files.
  #checkov:skip=CKV_AWS_21:Versioning disabled to avoid retaining transferred sensitive files.
  #checkov:skip=CKV2_AWS_62:Temporary transfer bucket does not require event notifications.

  bucket = "restaurant-${var.environment}-ansible-transfer-${data.aws_caller_identity.current.account_id}"

  force_destroy = false

  tags = {
    Project     = var.project_name
    Environment = var.environment
    ManagedBy   = "Terraform"
    Component   = "AnsibleTransfer"
  }
}

resource "aws_s3_bucket_public_access_block" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  rule {
    id     = "cleanup-temporary-files"
    status = "Enabled"

    filter {}

    expiration {
      days = 1
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_policy" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid       = "DenyInsecureTransport"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"

        Resource = [
          aws_s3_bucket.ansible_transfer.arn,
          "${aws_s3_bucket.ansible_transfer.arn}/*"
        ]

        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
          }
        }
      }
    ]
  })
}

data "aws_region" "ansible_transfer" {}

resource "aws_s3_bucket_logging" "ansible_transfer" {
  bucket = aws_s3_bucket.ansible_transfer.id

  target_bucket = "restaurant-${var.environment}-access-logs-${data.aws_caller_identity.current.account_id}-${data.aws_region.ansible_transfer.region}"

  target_prefix = "ansible-transfer/"
}