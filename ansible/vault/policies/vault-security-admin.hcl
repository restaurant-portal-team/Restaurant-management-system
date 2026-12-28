# Authentication methods management
path "sys/auth" {
  capabilities = ["read", "list"]
}

path "sys/auth/*" {
  capabilities = ["create", "read", "update", "delete", "list", "sudo"]
}

path "auth/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

# ACL policy management
path "sys/policies/acl" {
  capabilities = ["read", "list"]
}

path "sys/policies/acl/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

# Secrets engine management
path "sys/mounts" {
  capabilities = ["read", "list"]
}

path "sys/mounts/*" {
  capabilities = ["create", "read", "update", "delete", "list", "sudo"]
}

# KV v2 engine configuration
path "restaurant/config" {
  capabilities = ["read", "update"]
}

# MFA management
path "identity/mfa/*" {
  capabilities = ["create", "read", "update", "delete", "list", "sudo"]
}

# Identity information
path "identity/entity/id/*" {
  capabilities = ["read"]
}

path "identity/entity/name/*" {
  capabilities = ["read"]
}

# Audit configuration visibility
path "sys/audit" {
  capabilities = ["read", "list", "sudo"]
}

# Vault health information
path "sys/health" {
  capabilities = ["read"]
}

path "sys/seal-status" {
  capabilities = ["read"]
}

# Self-token management
path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}

path "auth/token/revoke-self" {
  capabilities = ["update"]
}

# Emergency root token recovery
path "sys/generate-root/attempt" {
  capabilities = ["create", "read", "update", "delete", "sudo"]
}

path "sys/generate-root/update" {
  capabilities = ["create", "update", "sudo"]
}

# Manage developer identity enrollment
path "identity/entity" {
  capabilities = ["create", "update"]
}

path "identity/entity-alias" {
  capabilities = ["create", "update"]
}

# View locked users
path "sys/locked-users" {
  capabilities = ["read", "sudo"]
}

# Unlock users
path "sys/locked-users/+/unlock/+" {
  capabilities = ["update", "sudo"]
}