# Allow listing and reading secrets engine information
path "sys/mounts" {
  capabilities = ["read", "list"]
}

# Allow secret creation, reading, updating and soft deletion
path "restaurant/data/*" {
  capabilities = ["create", "read", "update", "delete", "patch"]
}

# Allow secret metadata and version history
path "restaurant/metadata" {
  capabilities = ["read", "list"]
}

path "restaurant/metadata/*" {
  capabilities = ["read", "list"]
}

# Allow soft deletion of specific versions
path "restaurant/delete/*" {
  capabilities = ["update"]
}

# Allow restoration of deleted versions
path "restaurant/undelete/*" {
  capabilities = ["update"]
}

# Allow reading Vault health information
path "sys/health" {
  capabilities = ["read"]
}

path "sys/seal-status" {
  capabilities = ["read"]
}

# Allow administrator to manage their own token
path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}

path "auth/token/revoke-self" {
  capabilities = ["update"]
}