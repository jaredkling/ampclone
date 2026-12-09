#!/usr/bin/env bash
#
# Bootstrap OpenBao for Ampclone: KV v2 mount, app/guest policies, guest token
# role, and a new app token. Run with a root/sudo token during initial setup.
#
#   export BAO_ADDR=http://127.0.0.1:8200
#   export BAO_TOKEN=<initial-root-token>
#   ./tools/openbao-bootstrap.sh
#
# WARNING: This script is for a FRESH OpenBao deployment only. Do NOT run it
# against the existing production cluster. That cluster is already initialized,
# unsealed, and provisioned; its app token is managed in sops. Re-running this
# script creates a new app token and expects a root/sudo token. Use
# ~/nix-config/scripts/openbao/openbao-ampclone-token.sh for rotation.
# Never run `bao operator init` on an initialized cluster.
#
# The printed app token is privileged. Store it in OPENBAO_TOKEN or a root-only
# OPENBAO_TOKEN_FILE and give it to the Ampclone service, not to guests.
set -euo pipefail

: "${BAO_ADDR:=http://127.0.0.1:8200}"
: "${BAO_TOKEN:?Set BAO_TOKEN to a root/sudo token for bootstrap}"
KV_MOUNT="${KV_MOUNT:-ampclone}"
GUEST_POLICY="${GUEST_POLICY:-ampclone-guest}"
APP_POLICY="${APP_POLICY:-ampclone-app}"
GUEST_ROLE="${GUEST_ROLE:-ampclone-guest}"
TOKEN_TTL="${TOKEN_TTL:-24h}"
TOKEN_PERIOD="${TOKEN_PERIOD:-24h}"
APP_TOKEN_PERIOD="${APP_TOKEN_PERIOD:-720h}"
BAO="${BAO:-bao}"

export BAO_ADDR BAO_TOKEN

if ! command -v "$BAO" >/dev/null 2>&1; then
  echo "error: $BAO not found in PATH" >&2
  exit 1
fi

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if "$BAO" secrets list -format=json 2>/dev/null | grep -q "\"${KV_MOUNT}/\""; then
  echo "KV mount ${KV_MOUNT}/ already exists"
else
  echo "enabling KV v2 at ${KV_MOUNT}/"
  "$BAO" secrets enable -path="$KV_MOUNT" kv-v2
fi

cat >"$tmp/${GUEST_POLICY}.hcl" <<EOF
# Read-only access used by guest VMs.
path "${KV_MOUNT}/data/*" {
  capabilities = ["read"]
}

path "${KV_MOUNT}/metadata" {
  capabilities = ["list"]
}

path "${KV_MOUNT}/metadata/*" {
  capabilities = ["read", "list"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}
EOF

cat >"$tmp/${APP_POLICY}.hcl" <<EOF
# Ampclone control-plane access.
path "${KV_MOUNT}/*" {
  capabilities = ["create", "read", "update", "patch", "delete", "list"]
}

# Mint guest tokens only through the restricted role.
path "auth/token/create/${GUEST_ROLE}" {
  capabilities = ["create", "update"]
}

path "auth/token/revoke-accessor" {
  capabilities = ["update"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}
EOF

"$BAO" policy write "$GUEST_POLICY" "$tmp/${GUEST_POLICY}.hcl"
"$BAO" policy write "$APP_POLICY" "$tmp/${APP_POLICY}.hcl"

echo "configuring token role ${GUEST_ROLE}"
"$BAO" write "auth/token/roles/${GUEST_ROLE}" \
  allowed_policies="${GUEST_POLICY}" \
  orphan=true \
  renewable=true \
  token_ttl="${TOKEN_TTL}" \
  token_period="${TOKEN_PERIOD}" >/dev/null

echo
echo "Creating a new Ampclone app token (period ${APP_TOKEN_PERIOD})..."
echo "Store the value below as OPENBAO_TOKEN or OPENBAO_TOKEN_FILE."
echo
"$BAO" token create \
  -policy="$APP_POLICY" \
  -orphan \
  -period="$APP_TOKEN_PERIOD" \
  -display-name="ampclone-app" \
  -field=token
echo
echo "Done. Re-run this script to rotate the app token."
