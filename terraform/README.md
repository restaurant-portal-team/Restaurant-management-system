# Restaurant Management Portal — Infrastructure as Code

## Overview

This directory contains the Terraform Infrastructure as Code (IaC) configuration for the Restaurant Management Portal.

The infrastructure is designed to follow modular, secure, maintainable, and cost-conscious DevSecOps practices.

## Environment Strategy

- Local development uses React, NestJS, PostgreSQL 17, and HashiCorp Vault.
- AWS infrastructure targets a single production environment.
- A separate AWS development environment is intentionally excluded to avoid unnecessary infrastructure duplication and operational costs.
- Reusable Terraform modules support future environment expansion when required.

## Directory Structure

```text
terraform/
├── bootstrap/
│   └── remote-state/
├── modules/
├── environments/
│   └── prod/
└── README.md
```

| Directory | Responsibility |
|---|---|
| bootstrap/remote-state | Secure Terraform remote state infrastructure |
| modules | Reusable AWS infrastructure modules |
| environments/prod | Production-target infrastructure configuration |

## Infrastructure Roadmap

The following components are planned, subject to security, architecture, and cost reviews:

- Amazon S3 remote state storage
- Native S3 state locking
- AWS Identity and Access Management (IAM)
- Amazon VPC and networking
- Security groups
- Application S3 buckets
- Amazon Elastic Container Registry (ECR)
- Amazon Elastic Kubernetes Service (EKS)
- EKS Pod Identity
- Amazon SQS and dead-letter queues
- AWS Lambda
- Monitoring, logging, and auditing
- Secure CI/CD integration

## Security Principles

- Apply least-privilege IAM permissions.
- Never hardcode AWS credentials or application secrets.
- Encrypt sensitive data in transit and at rest.
- Protect Terraform state from unauthorized access.
- Enable remote state locking.
- Use dedicated IAM roles for infrastructure provisioning and application workloads.
- Use temporary credentials wherever practical.
- Use HashiCorp Vault for approved local development secret management.
- Use workload identities for AWS-hosted applications.
- Run Checkov infrastructure security scans.
- Review Terraform execution plans before applying changes.
- Document security exceptions and remaining risks.

## Terraform Workflow

Each infrastructure implementation must follow this workflow:

1. Define and review the infrastructure requirements.
2. Implement the Terraform configuration.
3. Format the configuration using Terraform.
4. Initialize the working directory.
5. Validate the configuration.
6. Perform infrastructure security scanning.
7. Generate and review the execution plan.
8. Obtain human approval.
9. Apply the approved infrastructure changes.
10. Verify the provisioned resources.
11. Document the implementation and verification results.
12. Commit the verified implementation to Git.

## State Management

Terraform state will be stored in a dedicated, private Amazon S3 bucket with encryption, versioning, restricted access, and native S3 state locking.

State files, saved execution plans, credentials, and sensitive variable values must never be committed to Git.

Terraform provider dependency lock files must remain version-controlled.

## Infrastructure Ownership

The Terraform directory is exclusively managed by the human developer.

AI development assistants must not create, modify, delete, execute, or deploy Terraform infrastructure configurations.

All infrastructure provisioning, state management, deployment, security verification, and Git operations are human-owned responsibilities.

## Cost Management

- Avoid unnecessary infrastructure duplication.
- Review AWS pricing before provisioning resources.
- Provision only resources required by the approved architecture.
- Monitor infrastructure usage and associated costs.
- Review the impact of resource removal before deleting any infrastructure.

## Current Status

- Infrastructure architecture: Approved
- Repository foundation: Configured
- Terraform directory structure: Created
- AWS resource provisioning: Not started

Infrastructure components will be implemented incrementally following the approved architecture and security requirements.