# S3 Integration Contract (Maintenance Phase 3)

Application-side contract for the human-owned AWS infrastructure behind dish images, staff profile pictures and the
restaurant logo. The application never creates, inspects or modifies buckets, policies, IAM roles, KMS keys, CORS or
lifecycle rules. Status of the live integration: **PENDING INFRASTRUCTURE** (verified locally only, with a loopback
fake S3).

## 1. Configuration (environment variables or Vault-injected)

| Variable | Required | Meaning |
|---|---|---|
| `S3_IMAGE_MANAGEMENT_ENABLED` | always (`true`/`false`, default `false`) | `false`: no S3 client is created, no AWS call is made; the portal shows initials and placeholders and upload routes answer 503. |
| `AWS_REGION` | when enabled | Region of both buckets, e.g. `eu-north-1`. |
| `S3_PUBLIC_BUCKET_NAME` | when enabled | Bucket for published images. |
| `S3_PRIVATE_BUCKET_NAME` | when enabled | Bucket for avatars and upload staging. Must differ from the public bucket. |
| `S3_TEST_HARNESS_ENABLED`, `S3_TEST_ENDPOINT_URL` | never in production | Local automated tests only: a bare `http://` loopback origin of a fake S3. Rejected when `NODE_ENV=production` or for any non-loopback host. Uses fixed dummy credentials, so the real credential chain is never consulted. |

- Bucket names are validated as DNS-compatible names without dots (virtual-hosted HTTPS URLs need no custom TLS).
- Values are never echoed in validation errors or logs. No account IDs, domains or credentials appear in code.
- Credentials: AWS SDK v3 **default credential provider chain** only (EKS Pod Identity or IRSA in the cluster).
  Never configure access keys for the application.

## 2. Buckets and prefixes

| Bucket | Prefix | Content | Access |
|---|---|---|---|
| PUBLIC | `dishes/{menuItemId}/{uuid}.webp` | published dish images (max 1600 px) | anonymous read |
| PUBLIC | `branding/logo/{uuid}.webp` | restaurant logo (max 1024 px) | anonymous read |
| PRIVATE | `avatars/{userId}/{uuid}.webp` | staff profile pictures (512 x 512) | presigned GET only (5 minutes) |
| PRIVATE | `staging/dish/{uploadId}`, `staging/avatar/{uploadId}`, `staging/logo/{uploadId}` | raw browser uploads before verification | presigned POST only |

- Final objects are immutable (a new UUID key per upload); the application writes
  `Cache-Control: public, max-age=31536000, immutable` (public) or `private, no-store` (avatars).
- Every object is WebP re-encoded by the backend from verified bytes; EXIF/GPS/ICC metadata is removed.
- Object Ownership: **Bucket owner enforced** (ACLs disabled) on both buckets. The application never sets ACLs.

## 3. Least-privilege IAM for the backend workload role

Replace `PUBLIC_BUCKET` / `PRIVATE_BUCKET` with the real names.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "PrivateStagingUploadSigningAndVerification",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::PRIVATE_BUCKET/staging/*"
    },
    {
      "Sid": "PrivateAvatars",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::PRIVATE_BUCKET/avatars/*"
    },
    {
      "Sid": "PrivateMissingObjectsAs404",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::PRIVATE_BUCKET"
    },
    {
      "Sid": "PublishedImages",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": [
        "arn:aws:s3:::PUBLIC_BUCKET/dishes/*",
        "arn:aws:s3:::PUBLIC_BUCKET/branding/logo/*"
      ]
    }
  ]
}
```

- `s3:PutObject` on `staging/*` is needed because presigned POSTs are signed with the workload's credentials.
- `s3:ListBucket` on the private bucket makes HEAD on a not-yet-uploaded staging key return 404 (the application
  answers "file not uploaded yet, retry"); without it S3 returns 403 and the confirm call answers 503 instead.
- No `s3:PutObjectAcl`, `s3:PutBucket*`, `s3:DeleteBucket*` or wildcard actions. If buckets use SSE-KMS with a
  customer-managed key, add `kms:GenerateDataKey` and `kms:Decrypt` on that key only.
- No Lambda, SQS, SES or DynamoDB permissions are required.

## 4. Bucket policies and public access

- **PUBLIC bucket**: allow anonymous `s3:GetObject` **only** on `dishes/*` and `branding/logo/*`. Keep
  "Block public ACLs" and "Ignore public ACLs" on; allow the public bucket policy (BlockPublicPolicy and
  RestrictPublicBuckets off for this bucket only). No public list, write or delete.
- **PRIVATE bucket**: all four Block Public Access settings on. No anonymous access of any kind.
- Recommended on both: deny non-TLS requests (`aws:SecureTransport = false`).

```json
{
  "Sid": "PublicReadPublishedImagesOnly",
  "Effect": "Allow",
  "Principal": "*",
  "Action": "s3:GetObject",
  "Resource": ["arn:aws:s3:::PUBLIC_BUCKET/dishes/*", "arn:aws:s3:::PUBLIC_BUCKET/branding/logo/*"]
}
```

## 5. Browser CORS

Browsers upload **directly** to the private bucket (multipart POST with upload progress, which triggers a preflight).

PRIVATE bucket CORS (exact web origins only, never `*`):

```json
[
  {
    "AllowedOrigins": ["https://YOUR-WEB-ORIGIN"],
    "AllowedMethods": ["POST"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 300
  }
]
```

- Images are shown with `<img>` (no CORS needed). The PUBLIC bucket needs no CORS rule.
- The browser sends no cookies to S3 (`withCredentials` is false).

## 6. Content Security Policy (frontend hosting, human-owned)

When the frontend is served with a CSP, add the bucket origins:

```
img-src     'self' blob: https://PUBLIC_BUCKET.s3.REGION.amazonaws.com https://PRIVATE_BUCKET.s3.REGION.amazonaws.com
connect-src 'self' https://API-ORIGIN https://PRIVATE_BUCKET.s3.REGION.amazonaws.com
```

`blob:` is required for the local preview of a picked file. The API keeps Helmet's default CSP (JSON only).

## 7. Encryption

- Default encryption SSE-S3 is sufficient; SSE-KMS works with the KMS permissions above.
- In transit: HTTPS only (virtual-hosted `https://BUCKET.s3.REGION.amazonaws.com` URLs; no custom domain).

## 8. Lifecycle (bounded growth)

- PRIVATE `staging/`: expire current objects after **1 day**; abort incomplete multipart uploads after 1 day.
  The application already deletes staging objects (confirmed: at once; abandoned: about 15 minutes after the upload window closes).
- No expiration on `dishes/`, `branding/logo/` or `avatars/`: the application deletes replaced and removed objects
  itself (only after the database no longer references them).
- If versioning is enabled, expire noncurrent versions (for example after 30 days) so deletions free storage.
- Database records: finished `image_uploads` and done `image_cleanup` rows older than 30 days are purged hourly by the
  SECURITY DEFINER function `purge_image_records()` (the runtime role has no DELETE on these tables).

## 9. Network: workload identity and S3 Gateway VPC endpoint

- The backend reaches S3 through the regional endpoint; an **S3 Gateway VPC endpoint** in the cluster VPC works
  without application changes (route-table based; standard regional hostnames).
- Do **not** add a blanket `aws:SourceVpce` deny to the buckets: browsers upload to the private bucket and read the
  public bucket from the internet, and presigned avatar GETs come from staff browsers. A VPC-endpoint condition may be
  applied only to backend-only actions (for example `s3:DeleteObject` and writes to final prefixes) if desired.
- EKS Pod Identity or IRSA must give the backend pods the role from section 3; nothing is read from files or env keys.

## 10. Behaviour notes for operators

- Presigned upload policy: exact key, `content-length-range` 1 byte to 5 MB, valid 5 minutes.
- Presigned avatar GET URLs are valid for 5 minutes. A URL that was already handed out stays usable until it expires,
  even after the picture is replaced or the account is deactivated (S3 cannot revoke it earlier). The API never caches
  or logs these URLs (`Cache-Control: no-store`); the frontend refreshes them every 4 minutes.
- A sweeper in every backend replica (safe to run in parallel) deletes obsolete objects every minute with retry and
  backoff, and never deletes a key that is still referenced.
- Disabled mode: with `S3_IMAGE_MANAGEMENT_ENABLED=false` the application is fully usable without AWS.

## 11. Human checklist before enabling

1. Create both buckets (distinct names, same region), Object Ownership "bucket owner enforced", default encryption.
2. Apply Block Public Access, the public-read policy (section 4) and the private CORS rule (section 5).
3. Attach the IAM policy (section 3) to the backend workload role (Pod Identity / IRSA).
4. Add the staging lifecycle rule (section 8) and the CSP origins (section 6).
5. Set the four variables (section 1) and restart the backend; confirm `GET /api/v1/me/profile` reports
   `imageUploadsEnabled: true`, then upload a picture from My Profile.
