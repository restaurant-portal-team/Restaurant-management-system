path "database/config/restaurant-prod" {
  capabilities = ["create", "read", "update"]
}

path "database/static-roles/restaurant-app" {
  capabilities = ["create", "read", "update"]
}

path "database/static-creds/restaurant-app" {
  capabilities = ["read"]
}

path "database/rotate-role/restaurant-app" {
  capabilities = ["update"]
}

path "database/config" {
  capabilities = ["list"]
}

path "database/static-roles" {
  capabilities = ["list"]
}