resource "aws_s3_bucket_policy" "images" {
  for_each = aws_s3_bucket.images

  bucket = each.value.id

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = concat(
      [
        {
          Sid       = "DenyInsecureTransport"
          Effect    = "Deny"
          Principal = "*"
          Action    = "s3:*"

          Resource = [
            each.value.arn,
            "${each.value.arn}/*"
          ]

          Condition = {
            Bool = {
              "aws:SecureTransport" = "false"
            }
          }
        }
      ],
      each.key == "public" ? [
        {
          Sid       = "AllowPublishedImageRead"
          Effect    = "Allow"
          Principal = "*"
          Action    = "s3:GetObject"

          Resource = [
            "${each.value.arn}/dishes/*",
            "${each.value.arn}/branding/logo/*"
          ]
        }
      ] : []
    )
  })

  depends_on = [
    aws_s3_bucket_public_access_block.private_images,
    aws_s3_bucket_public_access_block.public_images,
    aws_s3_bucket_ownership_controls.images
  ]
}