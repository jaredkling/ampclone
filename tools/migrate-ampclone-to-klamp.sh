#!/usr/bin/env bash
#
# Migrate OpenBao state from the legacy "ampclone" names to "klamp".
#
# The Klamp app token deliberately cannot create mounts, policies, roles, or
# tokens, so this one migration needs a root/sudo token:
#
#   export BAO_ADDR=http://127.0.0.1:8200
#   export BAO_TOKEN=<root-or-sudo-token>
#   ./tools/migrate-ampclone-to-klamp.sh
#
# It copies every KV v2 value and its description from ampclone/ to klamp/,
# then reuses openbao-bootstrap.sh to create klamp-app, klamp-guest and a new
# app token. The new token must be stored in your sops/token file before the
# app is restarted.
#
# Set APPLY_ENV=1 to also rewrite OPENBAO_KV_MOUNT/GUEST_POLICY/GUEST_ROLE in
# .env once the migration succeeds. Do not set it until the new app token is
# in place.
set -euo pipefail

: "${BAO_ADDR:=http://127.0.0.1:8200}"
: "${BAO_TOKEN:?Set BAO_TOKEN to a root/sudo token}"
OLD_MOUNT="${OLD_MOUNT:-ampclone}"
NEW_MOUNT="${NEW_MOUNT:-klamp}"
BAO="${BAO:-bao}"
BAO_ADDR="${BAO_ADDR%/}"

for bin in "$BAO" curl jq; do
  if ! command -v "$bin" >/dev/null 2>&1; then
    echo "error: $bin not found in PATH" >&2
    exit 1
  fi
done

export BAO_ADDR BAO_TOKEN

if "$BAO" secrets list -format=json 2>/dev/null | grep -q "\"${NEW_MOUNT}/\""; then
  echo "KV mount ${NEW_MOUNT}/ already exists"
else
  echo "enabling KV v2 at ${NEW_MOUNT}/"
  "$BAO" secrets enable -path="$NEW_MOUNT" kv-v2
fi

url="${BAO_ADDR}/v1"
auth=(-H "X-Vault-Token: ${BAO_TOKEN}")
count=0

keys="$(curl -fsS "${auth[@]}" "${url}/${OLD_MOUNT}/metadata?list=true" | jq -r '.data.keys[]?')"
if [ -z "$keys" ]; then
  echo "No keys found under ${OLD_MOUNT}/ (nothing to copy)"
else
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    case "$key" in */) continue ;; esac
    encoded="$(jq -rn --arg value "$key" '$value|@uri')"
    # The GitHub refresh token was an internal, hidden secret under the old
    # prefix. Migrate it to the new internal prefix so it stays hidden.
    target="$key"
    case "$key" in _amp_github_refresh_token) target="_klamp_github_refresh_token" ;; esac
    target_encoded="$(jq -rn --arg value "$target" '$value|@uri')"

    data="$(curl -fsS "${auth[@]}" "${url}/${OLD_MOUNT}/data/${encoded}" | jq -c '.data.data')"
    custom="$(curl -fsS "${auth[@]}" "${url}/${OLD_MOUNT}/metadata/${encoded}" | jq -c '.data.custom_metadata // {}')"

    # Write the full data object so multi-key values survive exactly.
    curl -fsS -X POST "${auth[@]}" -H 'content-type: application/json' \
      --data "$(jq -cn --argjson data "$data" '{data: $data}')" \
      "${url}/${NEW_MOUNT}/data/${target_encoded}" >/dev/null

    if [ "$custom" != "{}" ]; then
      curl -fsS -X POST "${auth[@]}" -H 'content-type: application/json' \
        --data "$(jq -cn --argjson metadata "$custom" '{custom_metadata: $metadata}')" \
        "${url}/${NEW_MOUNT}/metadata/${target_encoded}" >/dev/null
    fi

    count=$((count + 1))
    if [ "$target" != "$key" ]; then
      echo "copied ${key} as ${target}"
    else
      echo "copied ${key}"
    fi
  done <<<"$keys"
fi

echo
echo "Copied ${count} secret(s) from ${OLD_MOUNT}/ to ${NEW_MOUNT}/."
echo "Creating new klamp policies, guest role, and app token..."
echo

KV_MOUNT="$NEW_MOUNT" \
  GUEST_POLICY="${GUEST_POLICY:-klamp-guest}" \
  APP_POLICY="${APP_POLICY:-klamp-app}" \
  GUEST_ROLE="${GUEST_ROLE:-klamp-guest}" \
  "$(dirname "$0")/openbao-bootstrap.sh"

if [ "${APPLY_ENV:-0}" = "1" ]; then
  if [ ! -f .env ]; then
    echo "warning: no .env in $(pwd); skipping env rewrite" >&2
  else
    sed -i \
      -e "s/^OPENBAO_KV_MOUNT=.*/OPENBAO_KV_MOUNT=${NEW_MOUNT}/" \
      -e "s/^OPENBAO_GUEST_POLICY=.*/OPENBAO_GUEST_POLICY=${GUEST_POLICY:-klamp-guest}/" \
      -e "s/^OPENBAO_GUEST_ROLE=.*/OPENBAO_GUEST_ROLE=${GUEST_ROLE:-klamp-guest}/" \
      .env
    echo "updated .env OpenBao names"
  fi
fi

cat <<EOF

Next steps:
  1. Store the app token printed above in your sops/token file.
  2. Restart Klamp. It will adopt data/ampclone.db as data/klamp.db on start.
  3. Verify: the Secrets page lists all values, and a guest can run
     "klamp-secret get NAME --raw" in a VM.

Old data under ${OLD_MOUNT}/ is left untouched. Revoke the old app token and
delete the old mount/policies only after verification.
EOF
