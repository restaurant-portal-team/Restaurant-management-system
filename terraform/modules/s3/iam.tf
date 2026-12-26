resource "aws_iam_policy" "application_images" {
  name        = "restaurant-${var.environment}-application-images"
  description = "Least-privilege access to restaurant application images"

  policy = jsonencode({
    Version = "2012-10-17"

    Statement = [
      {
        Sid    = "ListApplicationBuckets"
        Effect = "Allow"
        Action = "s3:ListBucket"

        Resource = [
          aws_s3_bucket.images["public"].arn,
          aws_s3_bucket.images["private"].arn
        ]
      },
      {
        Sid    = "ManagePublishedImages"
        Effect = "Allow"

        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject"
        ]

        Resource = [
          "${aws_s3_bucket.images["public"].arn}/dishes/*",
          "${aws_s3_bucket.images["public"].arn}/branding/logo/*"
        ]
      },
      {
        Sid    = "ManagePrivateImages"
        Effect = "Allow"

        Action = [
          "s3:GetObject",
          "s3:PutObject",
          "s3:DeleteObject"
        ]

        Resource = [
          "${aws_s3_bucket.images["private"].arn}/staging/dish/*",
          "${aws_s3_bucket.images["private"].arn}/staging/logo/*",
          "${aws_s3_bucket.images["private"].arn}/staging/avatar/*",
          "${aws_s3_bucket.images["private"].arn}/avatars/*"
        ]
      }
    ]
  })
}