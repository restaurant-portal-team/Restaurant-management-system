# Manage authentication methods
path "sys/auth" {
  capabilities = ["read", "list"]
}

path "sys/auth/*" {
  capabilities = ["create", "read", "update", "delete", "list", "sudo"]
}

# Manage authentication configurations and users
path "auth/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

# Manage ACL policies
path "sys/policies/acl" {
  capabilities = ["read", "list"]
}

path "sys/policies/acl/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

# Manage secrets engines
path "sys/mounts" {
  capabilities = ["read", "list"]
}

path "sys/mounts/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

# Application secrets - create, read, update and delete
path "restaurant/data/*" {
  capabilities = ["create", "read", "update", "delete", "list", "patch"]
}

# List and inspect secret metadata
path "restaurant/metadata/*" {
  capabilities = ["read", "list"]
}

# Soft-delete specific secret versions
path "restaurant/delete/*" {
  capabilities = ["update"]
}

# Restore soft-deleted secret versions
path "restaurant/undelete/*" {
  capabilities = ["update"]
}

# Inspect audit configuration
path "sys/audit" {
  capabilities = ["read", "list", "sudo"]
}

# Inspect Vault health
path "sys/health" {
  capabilities = ["read"]
}

# Inspect seal status
path "sys/seal-status" {
  capabilities = ["read"]
}

# Inspect own token
path "auth/token/lookup-self" {
  capabilities = ["read"]
}

# Renew own token
path "auth/token/renew-self" {
  capabilities = ["update"]
}

# Revoke own token
path "auth/token/revoke-self" {
  capabilities = ["update"]
}