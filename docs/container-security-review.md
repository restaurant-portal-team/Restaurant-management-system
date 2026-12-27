# Container Security Review

Review date: 2026-12-27
Status: Conditional approval for private deployment

## Container Images

| Image | HIGH | CRITICAL | Secret Scan |
|---|---:|---:|---|
| restaurant-backend:distroless | 1 | 0 | PASS |
| restaurant-backend:migration-distroless | 1 | 0 | PASS |
| restaurant-frontend:patched | 0 | 0 | PASS |

## Security and Optimization

- Multi-stage Docker builds
- Digest-pinned base images
- Non-root runtime users
- Distroless backend and migration images
- Unprivileged Alpine Nginx frontend
- BuildKit secrets for private package authentication
- Verified Prisma schema engine
- Separate runtime and migration images
- No secrets detected by Trivy

## Accepted Residual Risk

CVE: CVE-2026-146838
Package: libc6
Installed version: 2.41-12+deb13u6
Severity: HIGH
Fixed version: Not available at review time

The same vulnerability affects both backend images.

Locale verification confirmed that no locale archive or
configured LANG, LC_ALL or LC_CTYPE variables were present.
This does not establish that the vulnerability is eliminated.

Temporary risk acceptance: Approved for private deployment only.

## Required Deployment Controls

- Run as non-root
- Read-only root filesystem
- Drop all Linux capabilities
- Disable privilege escalation
- RuntimeDefault seccomp profile
- Restrict network access

## Remediation

Review date: 2027-01-03

Rebuild and rescan when a security fix becomes available.
Do not suppress the vulnerability finding.
Reassess the risk before public production release.

## Pending Verification

- Production database migrations
- Full application startup
- Kubernetes security controls
- End-to-end application testing
- Automatic credential refresh

## Temporary CI Publishing Exception

Approved: 2026-12-27

Scope: Private AWS ECR and private Docker Hub backend repositories.
Images: Backend and migration only.

Exception: CVE-2026-146838
Package: libc6
Installed version: 2.41-12+deb13u6
Severity: HIGH
Operating system: Debian 13
Condition: No fixed version available.

Expires: 2027-01-03 00:00 PKT.

All other HIGH and CRITICAL findings remain blocking.
Secret findings remain blocking.
The accepted vulnerability remains visible in CI logs.
Public backend publishing is prohibited.