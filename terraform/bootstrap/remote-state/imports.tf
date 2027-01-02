# scripts/restonex.ps1 creates the bucket first, because this state is stored in it. These blocks adopt it.
# They do nothing once the resources are in the state.

import {
  to = aws_s3_bucket.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_versioning.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_public_access_block.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_server_side_encryption_configuration.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_ownership_controls.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_policy.terraform_state
  id = var.state_bucket_name
}

import {
  to = aws_s3_bucket_lifecycle_configuration.terraform_state
  id = var.state_bucket_name
}
