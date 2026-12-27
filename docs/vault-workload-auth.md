# Vault Workload Authentication

Status: Verified
Authentication method: JWT
Auth mount: restaurant-eks
Namespace: restaurant-prod
Audience: restaurant-vault
Signing algorithm: RS256
Private Vault endpoint: https://10.0.11.50:8200

## Roles

| Role | Policy | Token type | TTL | Maximum TTL |
|---|---|---|---|---|
| restaurant-backend | restaurant-backend | service | 10m | 30m |
| restaurant-migrator | restaurant-migrator | batch | 5m | 5m |

Both roles are bound to their exact Kubernetes service account
subjects. Default Vault policies are disabled for these roles.

## Policy Files

- database/provisioning/vault-restaurant-backend.hcl
- database/provisioning/vault-restaurant-migrator.hcl

## Verification

14/14 authentication and authorization tests passed.

- Private TLS connectivity verified
- Application credential retrieval verified
- Migration credential retrieval verified
- Cross-role access denied
- Administrative access denied
- Frontend authentication denied

No credentials or tokens were printed by the test script.

Automatic runtime credential refresh remains pending.