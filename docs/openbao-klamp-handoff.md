# OpenBao → Klamp handoff

> **Integration note:** The Klamp OpenBao backend is implemented. This file is
> retained as the raw host handoff; see [`docs/openbao/README.md`](openbao/README.md)
> for current operations. Do not reinitialize OpenBao.

This is the current-state handoff for wiring **Klamp** to the OpenBao instance
running on the production host. It supersedes the bootstrap portions of the earlier
`openbao-handoff.md`.

## Status: OpenBao is ready

On the production host:

- OpenBao `2.7.2` is installed as a NixOS service.
- API/UI listen on `127.0.0.1:8200` only. The host firewall is disabled, so
  loopback binding is the security boundary.
- Storage is Raft at `/var/lib/openbao`.
- The cluster is initialized with **5 unseal shares / threshold 3**.
- Auto-unseal is enabled and working via `openbao-auto-unseal.service`. It reads
  the unseal keys from sops at `openbao/unseal_keys`.
- KV v2 is enabled at mount `klamp`.
- Policies `klamp-app` and `klamp-guest` exist.
- Token role `klamp-guest` exists.
- An Klamp app token exists and is stored in sops at `openbao/app_token`.
- The app token was tested against the `klamp` KV mount.
- The initial root token has been revoked. Klamp must not use a root token.
- The deprecated unauthenticated generate-root endpoint is disabled.

The original root token is **not** available. Do not re-initialize OpenBao. If a
root token is ever needed, use the unseal keys and the recovery procedure
documented in `~/nix-config/README.md`; do not re-run
`bao operator init`.

## Get the app token

On the production host, retrieve the token from the nix-config sops file:

```bash
sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml
```

Do not print it into logs or commit it. For a manual Klamp run:

```bash
umask 077
sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml > /tmp/klamp-openbao-token

export OPENBAO_ADDR=http://127.0.0.1:8200
export OPENBAO_TOKEN_FILE=/tmp/klamp-openbao-token
```

If Klamp is a NixOS service on the production host, prefer a sops-managed secret over a
plaintext file:

```nix
sops.secrets."openbao/app_token" = {
  owner = "klamp";
  group = "klamp";
  mode = "0400";
};

systemd.services.klamp.serviceConfig.Environment = [
  "OPENBAO_ADDR=http://127.0.0.1:8200"
  "OPENBAO_TOKEN_FILE=${config.sops.secrets."openbao/app_token".path}"
];
```

If the service uses `DynamicUser`, use a systemd credential or a tmpfiles rule
instead of a static owner/group.

## Klamp configuration

```dotenv
SECRETS_BACKEND=openbao

OPENBAO_ADDR=http://127.0.0.1:8200
OPENBAO_TOKEN_FILE=/run/secrets/openbao/app_token
# For local development only:
# OPENBAO_TOKEN=hvs....

OPENBAO_KV_MOUNT=klamp
OPENBAO_GUEST_POLICY=klamp-guest
OPENBAO_GUEST_ROLE=klamp-guest

OPENBAO_TOKEN_TTL=24h
OPENBAO_TOKEN_PERIOD=24h

# Renew the app token every 6 hours. The token itself has a 30-day period.
OPENBAO_APP_TOKEN_RENEW_SECONDS=21600
```

No namespace is used.

## What is already provisioned in OpenBao

### KV v2

| Purpose | Path |
| --- | --- |
| Secret value | `klamp/data/<NAME>` |
| Secret metadata | `klamp/metadata/<NAME>` |
| List names | `GET /v1/klamp/metadata?list=true` |
| Read value | `GET /v1/klamp/data/<NAME>` |
| Write value | `POST /v1/klamp/data/<NAME>` |
| Delete all versions | `DELETE /v1/klamp/metadata/<NAME>` |

Write payload:

```json
{
  "data": {
    "value": "<secret>"
  },
  "custom_metadata": {
    "description": "GitHub PAT for pushes"
  }
}
```

`custom_metadata` is used for the description in the UI. Reading a KV v2 value
returns:

```json
{
  "data": {
    "data": {
      "value": "<secret>"
    },
    "metadata": {
      "created_time": "2026-12-08T20:00:00.000000Z",
      "updated_time": "2026-12-08T20:00:00.000000Z",
      "version": 1
    }
  }
}
```

### Policies

`klamp-app`:

```hcl
path "klamp/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

path "auth/token/create/klamp-guest" {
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
```

`klamp-guest`:

```hcl
path "klamp/data/*" {
  capabilities = ["read", "list"]
}

path "klamp/metadata*" {
  capabilities = ["read", "list"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}
```

### Guest token role

`klamp-guest`:

- `orphan=true`
- `period=24h`
- `token_ttl=24h`
- `allowed_policies=klamp-guest`

Guest tokens are read-only and cannot write secrets.

## What the Klamp agent still needs to do

Use the design in `openbao-handoff.md` for the full details. The remaining work
is the app-side implementation:

1. Add `server/src/config.ts` parsing for the OpenBao variables above.
2. Add a `SecretStore` interface with `local` and `openbao` implementations.
3. Extract the current local crypto helpers; keep `LocalSecretStore` working.
4. Implement `OpenBaoStore` with plain `fetch`:
   - `request(token, method, path, body?)` using `X-Vault-Token`.
   - KV v2 CRUD and metadata.
   - `issueGuestCredential(threadId)` → `POST /v1/auth/token/create/klamp-guest`.
   - `validateGuestToken(token)` → `GET /v1/auth/token/lookup-self`.
   - `guestList` / `guestGet` using the guest token.
   - `revokeGuestCredential(accessor)` → `POST /v1/auth/token/revoke-accessor`.
   - `valuesForRedaction()` with a ~10–15 second cache, invalidated on writes.
   - `health()` via `lookup-self` with the app token.
5. Refactor the loopback broker to delegate to the store, preserving the
   existing `/v1/secrets` and `/v1/secrets/:name` response shapes for
   `klamp-secret`.
6. Add `secretAccessor?: string` to `VmMeta`; mint and install a guest token on
   every VM start/resume; revoke it on destroy/reset.
7. Update routes, settings, health, and UI to use the store.
8. Add the `secret_usage` table for `lastUsedAt` / `useCount`.
9. Add the unit tests and the optional KVM OpenBao-mode test.
10. Add the README section below.

### Guest token flow

Create:

```http
POST /v1/auth/token/create/klamp-guest
X-Vault-Token: <app token>
Content-Type: application/json

{
  "meta": { "thread_id": "<thread id>" },
  "display_name": "klamp-<thread id>"
}
```

Validate/renew:

```http
GET  /v1/auth/token/lookup-self
POST /v1/auth/token/renew-self
X-Vault-Token: <guest token>
```

Lookup response fields to read:

- `data.meta.thread_id`
- `data.ttl`
- `data.period`
- `data.renewable`
- `data.accessor`

Renew when `ttl` falls below half the period, for example below `12h` for a
`24h` period. Mint a fresh guest token on every VM start/resume so idle VMs do
not depend on renewal.

Revoke:

```http
POST /v1/auth/token/revoke-accessor
X-Vault-Token: <app token>
Content-Type: application/json

{ "accessor": "<guest accessor>" }
```

The broker should call the store for guest operations so OpenBao sees the guest
token and can enforce policy and audit the request.

## README addition: creating and accessing secrets

Add a section like this to Klamp’s README.

### Secrets UI

1. Open **Secrets**.
2. Select **Add secret**.
3. Enter a name, value, and optional description.
4. Save. The value is written to `klamp/data/<NAME>` in OpenBao and is
   never shown again after creation unless explicitly revealed.

The Secrets page should show the backend as **OpenBao** and a clear error if
OpenBao is sealed or the app token is invalid.

### From the OpenBao CLI on production

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

# Create or update a secret
bao kv put -mount=klamp GitHub-PAT value='ghp_...'
bao kv metadata put -mount=klamp \
  -custom-metadata=description='GitHub PAT for pushes' GitHub-PAT

# List names
bao kv list -mount=klamp

# Read the value
bao kv get -mount=klamp -field=value GitHub-PAT

# Read metadata only
bao kv metadata get -mount=klamp GitHub-PAT

# Delete the secret and all versions
bao kv metadata delete -mount=klamp GitHub-PAT
```

### From the HTTP API

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

# Write
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/klamp/data/GitHub-PAT" \
  -d '{"data":{"value":"ghp_..."},"custom_metadata":{"description":"GitHub PAT"}}'

# Read
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/klamp/data/GitHub-PAT"

# List
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/klamp/metadata?list=true"

# Delete
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  -X DELETE "$BAO_ADDR/v1/klamp/metadata/GitHub-PAT"
```

### From a VM

The guest token is installed at `/etc/klamp/secrets-token`; the CLI does not
change:

```bash
klamp-secret list
klamp-secret get GitHub-PAT
klamp-secret get GitHub-PAT --raw
```

VMs can read all secrets in the `klamp` mount. They cannot write.

### Rotating the app token

The app token is periodic and renewable. If it is compromised or needs
rotation, use the recovery procedure on the production host (the root token is revoked).
Re-running `scripts/openbao/openbao-klamp-token.sh` requires a root token or the
temporary unauthenticated generate-root recovery path described in the
nix-config README. After rotating, update the Klamp token file/credential and
restart Klamp.

## Verification checklist

Run these on the production host before calling the Klamp integration done.

### 1. OpenBao is up and unsealed

```bash
bao status
systemctl status openbao openbao-auto-unseal --no-pager
```

Expected: `Sealed false`, and `openbao-auto-unseal.service` finished
successfully.

### 2. App token is valid

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/auth/token/lookup-self" | jq '.data | {policies, ttl, period, renewable}'
```

Expected: the policy list includes `klamp-app` and `default`.

### 3. App token can write/read/delete KV

```bash
curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/klamp/data/klamp-smoke" \
  -d '{"data":{"value":"ok"},"custom_metadata":{"description":"smoke test"}}'

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/klamp/data/klamp-smoke" | jq -r '.data.data.value'

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -X DELETE "$BAO_ADDR/v1/klamp/metadata/klamp-smoke"
```

Expected: `ok`.

### 4. App token can mint a guest token

```bash
guest_json=$(curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/auth/token/create/klamp-guest" \
  -d '{"meta":{"thread_id":"smoke"},"display_name":"klamp-smoke"}')

guest_token=$(jq -r '.auth.client_token' <<<"$guest_json")
guest_accessor=$(jq -r '.auth.accessor' <<<"$guest_json")

curl -fsS -H "X-Vault-Token: $guest_token" \
  "$BAO_ADDR/v1/auth/token/lookup-self" | jq '.data | {policies, ttl, period, renewable, meta}'
```

Expected: `klamp-guest`, `default`, `ttl` around 24h, and
`meta.thread_id == "smoke"`.

### 5. Guest token can read/list but not write

```bash
curl -fsS -H "X-Vault-Token: $guest_token" \
  "$BAO_ADDR/v1/klamp/metadata?list=true"

# This should return 403.
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "X-Vault-Token: $guest_token" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/klamp/data/should-fail" \
  -d '{"data":{"value":"nope"}}'
```

Expected: list succeeds, write returns `403`.

### 6. Revoke the guest token

```bash
curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/auth/token/revoke-accessor" \
  -d "{\"accessor\":\"$guest_accessor\"}"
```

After this, the guest token should fail `lookup-self`.

### 7. Broker and VM

1. Start Klamp with `SECRETS_BACKEND=openbao`.
2. Confirm `GET /api/settings` reports `secretsBackend: "openbao"` and
   `secretsReady: true`.
3. Start a VM and confirm `/etc/klamp/secrets-token` was installed.
4. In the VM:

   ```bash
   klamp-secret list
   klamp-secret get klamp-smoke
   ```

5. Destroy the VM and confirm its guest token accessor was revoked.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `503 sealed` | OpenBao is sealed. Check `bao status` and `systemctl status openbao-auto-unseal`. |
| `http: server gave HTTP response to HTTPS client` | `BAO_ADDR` is missing or using `https://`. Use `http://127.0.0.1:8200`. |
| `403 permission denied` on KV | Wrong token, wrong mount, or the policy is not attached. |
| `404 no handler for route` | KV mount `klamp` is not enabled or `OPENBAO_KV_MOUNT` is wrong. |
| Guest token invalid | Token expired or was revoked. Mint a new guest token on VM start/resume. |
| `secretsReady: false` | OpenBao unreachable/sealed, or the app token is invalid. |
| Auto-unseal fails with `exec: sh not found` | The service PATH is missing `sh`; the nix-config unit now adds bash/coreutils. |
| Auto-unseal fails with `error expanding config path` | `HOME` is unset; the nix-config unit sets `HOME=/root` and `BAO_CONFIG_PATH=/dev/null`. |
| Auto-unseal tries HTTPS | `BAO_ADDR` is unset; the nix-config unit sets it to `http://127.0.0.1:8200`. |

## Security rules

- Never give Klamp or a VM the root token.
- The app token can read/write all `klamp/*` values and mint guest tokens.
  Protect it like a password.
- Guest tokens are read-only, orphaned, and periodic. They can read all secrets
  in the mount.
- Keep OpenBao bound to `127.0.0.1`. Do not expose `8200` on the LAN.
- Do not put the root token in sops. If a root token is needed for recovery, use
  the unseal keys and the documented temporary recovery procedure, then revoke
  the root token again.
- Keep Raft backups and sops unseal keys separate. Test restore before relying
  on it.

## NixOS files involved

- `modules/nixos/openbao/openbao.nix` — OpenBao service, loopback listener, Raft,
  and auto-unseal unit.
- `modules/nixos/openbao/default.nix` — enables `services.openbao.autoUnseal`.
- `scripts/openbao/openbao-bootstrap.sh` — first-time init/unseal/bootstrap helper.
- `scripts/openbao/openbao-klamp-token.sh` — creates/rotates the Klamp app
  token and ensures the mount/policies/role exist.
- `secrets/secrets.yaml` — contains `openbao/unseal_keys` and
  `openbao/app_token`.

## Open decisions for Klamp

- Keep the existing broker and `klamp-secret` CLI (recommended) or expose OpenBao
  directly to guests.
- Keep the Klamp Secrets UI as the single pane of glass, or link to the
  OpenBao UI.
- Add per-thread/per-secret paths later if VMs should not see every secret.
- Use AppRole instead of a periodic app token if rotation needs to be fully
  automated later.
