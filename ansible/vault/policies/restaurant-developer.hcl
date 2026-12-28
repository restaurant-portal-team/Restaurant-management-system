# Read development secrets
path "restaurant/data/dev/*" {
  capabilities = ["read"]
}

# List development secrets
path "restaurant/metadata/dev" {
  capabilities = ["list"]
}

path "restaurant/metadata/dev/*" {
  capabilities = ["read", "list"]
}