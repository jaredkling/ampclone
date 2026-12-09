# OpenBao for Ampclone

Canonical operational README for the **OpenBao** instance that backs Ampclone's
secret management on the production host.

> **Current status:** OpenBao is installed, initialized, unsealed, and provisioned.
> Ampclone's OpenBao store adapter is implemented and selected with
> `SECRETS_BACKEND=openbao`; the local SQLite backend remains the default fallback.
> This document describes the live OpenBao service, how to manage secrets there, and
> how Ampclone mints, uses, and revokes guest tokens.
>
> **Do not reinitialize OpenBao.** The initial root token has been revoked. Do not
> run `bao operator init`, do not re-run a bootstrap script, and do not replace the
> Raft state. If a root token is ever needed, use the unseal keys and the recovery
> procedure documented in `~/nix-config/README.md`.

## Contents

1. [Current state](#1-current-state)
2. [Safety and recovery](#2-safety-and-recovery)
3. [Get the app token](#3-get-the-app-token)
4. [Ampclone configuration](#4-ampclone-configuration)
5. [What OpenBao provides](#5-what-openbao-provides)
6. [Working with secrets today](#6-working-with-secrets-today)
7. [Guest token lifecycle](#7-guest-token-lifecycle)
8. [Integration status](#8-integration-status)
9. [Verification checklist](#9-verification-checklist)
10. [Rotating the app token](#10-rotating-the-app-token)
11. [Troubleshooting](#11-troubleshooting)
12. [Logging and tracing](#12-logging-and-tracing)
13. [Security rules](#13-security-rules)
14. [NixOS files involved](#14-nixos-files-involved)
15. [Open decisions](#15-open-decisions)
16. [References](#16-references)

## 1. Current state

On the production host:

- OpenBao `2.7.2` runs as a NixOS service.
- The API/UI listen on `127.0.0.1:8200` only. The host firewall is disabled, so
  loopback binding is the security boundary.
- Storage is Raft at `/var/lib/openbao`.
- The cluster is initialized with **5 unseal shares / threshold 3**.
- Auto-unseal works via `openbao-auto-unseal.service`, which reads the unseal keys
  from sops at `openbao/unseal_keys`.
- KV v2 is enabled at mount `ampclone`.
- Policies `ampclone-app` and `ampclone-guest` exist.
- Token role `ampclone-guest` exists.
- An Ampclone app token exists in sops at `openbao/app_token` and has been tested
  against the `ampclone` KV mount.
- The initial root token has been revoked. Ampclone must never use a root token.
- The deprecated unauthenticated generate-root endpoint is disabled.

The original root token is **not available**.

## 2. Safety and recovery

- **Never** give Ampclone, a VM, or a guest token the root token.
- **Never** run `bao operator init` on this cluster.
- Do not run `tools/openbao-bootstrap.sh` against the production host; that helper is for a
  fresh instance and creates a new app token.
- Do not commit the app token or unseal keys. Use sops and sops-managed files.
- Keep OpenBao bound to `127.0.0.1`; do not expose `8200` on the LAN.
- Keep Raft backups and sops unseal keys separate, and test restore.
- If a root token is required, follow the recovery procedure in
  `~/nix-config/README.md` using the unseal keys, then revoke the root
  token again.

## 3. Get the app token

On the production host, read the token from the nix-config sops file. Do not echo it into logs
or commit it.

```bash
sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml
```

For a manual Ampclone run, write it to a private temporary file instead of
printing it:

```bash
umask 077
sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml > /tmp/ampclone-openbao-token

export OPENBAO_ADDR=http://127.0.0.1:8200
export OPENBAO_TOKEN_FILE=/tmp/ampclone-openbao-token
```

For a NixOS service, prefer a sops-owned secret:

```nix
sops.secrets."openbao/app_token" = {
  owner = "ampclone";
  group = "ampclone";
  mode = "0400";
};

systemd.services.ampclone.serviceConfig.Environment = [
  "OPENBAO_ADDR=http://127.0.0.1:8200"
  "OPENBAO_TOKEN_FILE=${config.sops.secrets."openbao/app_token".path}"
];
```

If the service uses `DynamicUser`, use a systemd credential or a tmpfiles rule
instead of a static `owner`/`group`.

The current `ampclone.service` user unit on the production host uses a mode-`0600` token file at
`~/.config/ampclone/openbao-app-token` and sets `OPENBAO_TOKEN_FILE` in
`.env`. Move this to a systemd credential or a sops-owned NixOS secret if the
service becomes declaratively managed.

## 4. Ampclone configuration

These environment variables select and configure the OpenBao backend.

```dotenv
SECRETS_BACKEND=openbao

OPENBAO_ADDR=http://127.0.0.1:8200
OPENBAO_TOKEN_FILE=/run/secrets/openbao/app_token
# For local development only:
# OPENBAO_TOKEN=hvs....

OPENBAO_KV_MOUNT=ampclone
OPENBAO_GUEST_POLICY=ampclone-guest
OPENBAO_GUEST_ROLE=ampclone-guest

# Guest token TTL/period are set by the OpenBao token role (24h on production).
# Renew the app token every 6 hours. The app token itself has a 30-day period.
OPENBAO_APP_TOKEN_RENEW_SECONDS=21600
```

No OpenBao namespace is used.

Switching between `local` and `openbao` does not copy values; the two backends
are separate stores. Set `SECRETS_BACKEND=local` to access existing SQLite
secrets, or recreate them in OpenBao.

## 5. What OpenBao provides

### KV v2 paths

| Purpose | Path |
| --- | --- |
| Secret value | `ampclone/data/<NAME>` |
| Secret metadata | `ampclone/metadata/<NAME>` |
| List names | `GET /v1/ampclone/metadata?list=true` |
| Read value | `GET /v1/ampclone/data/<NAME>` |
| Write value | `POST /v1/ampclone/data/<NAME>` |
| Delete all versions | `DELETE /v1/ampclone/metadata/<NAME>` |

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

`custom_metadata.description` is the description shown in the Ampclone UI.
Reading a KV v2 value returns:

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

### App policy: `ampclone-app`

```hcl
path "ampclone/*" {
  capabilities = ["create", "read", "update", "delete", "list"]
}

path "auth/token/create/ampclone-guest" {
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

### Guest policy: `ampclone-guest`

```hcl
path "ampclone/data/*" {
  capabilities = ["read", "list"]
}

path "ampclone/metadata*" {
  capabilities = ["read", "list"]
}

path "auth/token/lookup-self" {
  capabilities = ["read"]
}

path "auth/token/renew-self" {
  capabilities = ["update"]
}
```

### Guest token role: `ampclone-guest`

- `orphan=true`
- `period=24h`
- `token_ttl=24h`
- `allowed_policies=ampclone-guest`

Guest tokens are read-only and cannot write secrets.

## 6. Working with secrets today

### 6.1 Ampclone Secrets UI

With `SECRETS_BACKEND=openbao`:

1. Open **Secrets**.
2. Select **Add secret**.
3. Enter a name, value, and optional description.
4. Save. The value is written to `ampclone/data/<NAME>` and is never shown again
   after creation unless explicitly revealed.

The page shows the backend as **OpenBao** and warns if OpenBao is sealed or the app
token is invalid. Secret names must be valid shell/environment identifiers
(`[A-Za-z_][A-Za-z0-9_]*`) because the VM CLI exposes them as environment
variables. The local backend is still available with `SECRETS_BACKEND=local`.

### 6.2 From the OpenBao CLI on the production host

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

# Create or update a secret
bao kv put -mount=ampclone GitHub-PAT value='ghp_...'
bao kv metadata put -mount=ampclone \
  -custom-metadata=description='GitHub PAT for pushes' GitHub-PAT

# List names
bao kv list -mount=ampclone

# Read the value
bao kv get -mount=ampclone -field=value GitHub-PAT

# Read metadata only
bao kv metadata get -mount=ampclone GitHub-PAT

# Delete the secret and all versions
bao kv metadata delete -mount=ampclone GitHub-PAT
```

### 6.3 From the HTTP API

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

# Write
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/ampclone/data/GitHub-PAT" \
  -d '{"data":{"value":"ghp_..."},"custom_metadata":{"description":"GitHub PAT"}}'

# Read
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/ampclone/data/GitHub-PAT"

# List
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/ampclone/metadata?list=true"

# Delete
curl -fsS \
  -H "X-Vault-Token: $BAO_TOKEN" \
  -X DELETE "$BAO_ADDR/v1/ampclone/metadata/GitHub-PAT"
```

### 6.4 From a VM

The guest token is installed at `/etc/amp/secrets-token`; the CLI does not change.

```bash
amp-secret list
amp-secret get GitHub-PAT
amp-secret get GitHub-PAT --raw
```

VMs can read all secrets in the `ampclone` mount. They cannot write. A secret
named `github_token` is used automatically by git for `github.com` through the
`amp-secret git-credential` helper; `gitlab_token` and `bitbucket_token` work the
same way.

### 6.5 GitHub OAuth

Ampclone can connect GitHub via **OAuth device flow** from Settings → GitHub:

1. Create a GitHub OAuth App and enable **Device Flow**.
2. Paste the client ID into Settings; no client secret or callback is used.
3. Authorize the one-time code.

The access token is stored as `github_token` (encrypted by the backend), and the
internal refresh token is stored as `_amp_github_refresh_token` (hidden from
guests and the Secrets UI). Ampclone refreshes the access token before expiry and
the git credential helper uses it automatically.

Default scopes are `repo workflow`, so GitHub Actions workflow files can be
pushed. Set `GITHUB_OAUTH_SCOPES` if you need a narrower or different set; changing
scopes requires reconnecting GitHub. This is a user token and can access every
repo the user can access. For per-repo, short-lived credentials, use a GitHub App
installation token or a fine-grained PAT instead. Disconnecting removes the local
tokens; revoke the OAuth App on GitHub to invalidate them there as well.

## 7. Guest token lifecycle

Ampclone mints one OpenBao token per VM thread and installs it in the guest.

### Create

```http
POST /v1/auth/token/create/ampclone-guest
X-Vault-Token: <app token>
Content-Type: application/json

{
  "meta": { "thread_id": "<thread id>" },
  "display_name": "ampclone-<thread id>"
}
```

The `ampclone-guest` token role supplies `orphan=true`, `period=24h`,
`token_ttl=24h`, and `allowed_policies=ampclone-guest`.

### Validate and renew

```http
GET  /v1/auth/token/lookup-self
POST /v1/auth/token/renew-self
X-Vault-Token: <guest token>
```

Read these fields from the lookup:

- `data.meta.thread_id`
- `data.ttl`
- `data.period`
- `data.renewable`
- `data.accessor`

Renew when `ttl` falls below half the period (for example, below 12h for a 24h
period). Mint a fresh guest token on every VM start/resume so idle VMs do not
depend on renewal.

### Revoke

```http
POST /v1/auth/token/revoke-accessor
X-Vault-Token: <app token>
Content-Type: application/json

{ "accessor": "<guest accessor>" }
```

The loopback broker calls the store for guest operations so OpenBao sees the
guest token and can enforce policy and audit the request. Ampclone should revoke
the stored accessor when a thread is destroyed or reset.

## 8. Integration status

The OpenBao backend is implemented:

- `server/src/config.ts` parses `SECRETS_BACKEND` and the `OPENBAO_*` variables.
- `server/src/secret-store.ts` defines the store interface.
- `server/src/local-secret-store.ts` keeps the existing encrypted-SQLite behavior.
- `server/src/openbao.ts` implements KV v2 CRUD, metadata, guest token issuance,
  `lookup-self` validation/renewal, accessor revocation, redaction caching, and
  health checks.
- `server/src/store.ts` selects the backend and wires local usage metadata.
- The loopback broker delegates to the store and preserves the
  `/v1/secrets` and `/v1/secrets/:name` shapes used by `amp-secret`.
- `VmMeta.secretAccessor` tracks each VM’s guest token; start/resume mint and
  install a fresh token, and destroy/reset revoke it.
- Routes, Settings, health, and the Secrets page report the backend and readiness.
- `secret_usage` stores `lastUsedAt` / `useCount` without storing values.
- Secret access emits structured logs with trace ids and writes a bounded
  `secret_audit` table exposed at `/api/secret-audit` and in the Secrets page.
- Unit tests cover the OpenBao store with a fake server and the audit/trace
  pipeline; the KVM suite supports `KVM_TEST_OPENBAO=1` for real end-to-end
  guest token/broker testing.

The detailed design is in [`docs/openbao-handoff.md`](../openbao-handoff.md).
The raw current-state handoff is [`docs/openbao-ampclone-handoff.md`](../openbao-ampclone-handoff.md).

## 9. Verification checklist

Run these on the production host when verifying or debugging the integration. They create
and delete a smoke-test secret and guest token; they do not reinitialize
anything.

### 9.1 OpenBao is up and unsealed

```bash
bao status
systemctl status openbao openbao-auto-unseal --no-pager
```

Expected: `Sealed false`, and `openbao-auto-unseal.service` finished successfully.

### 9.2 App token is valid

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN="$(sops -d --extract '["openbao"]["app_token"]' \
  ~/nix-config/secrets/secrets.yaml)"

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/auth/token/lookup-self" \
  | jq '.data | {policies, ttl, period, renewable}'
```

Expected: the policy list includes `ampclone-app` and `default`.

### 9.3 App token can write/read/delete KV

```bash
curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/ampclone/data/ampclone-smoke" \
  -d '{"data":{"value":"ok"},"custom_metadata":{"description":"smoke test"}}'

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  "$BAO_ADDR/v1/ampclone/data/ampclone-smoke" | jq -r '.data.data.value'

curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -X DELETE "$BAO_ADDR/v1/ampclone/metadata/ampclone-smoke"
```

Expected: `ok`.

### 9.4 App token can mint a guest token

```bash
guest_json=$(curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/auth/token/create/ampclone-guest" \
  -d '{"meta":{"thread_id":"smoke"},"display_name":"ampclone-smoke"}')

guest_token=$(jq -r '.auth.client_token' <<<"$guest_json")
guest_accessor=$(jq -r '.auth.accessor' <<<"$guest_json")

curl -fsS -H "X-Vault-Token: $guest_token" \
  "$BAO_ADDR/v1/auth/token/lookup-self" \
  | jq '.data | {policies, ttl, period, renewable, meta}'
```

Expected: `ampclone-guest`, `default`, `ttl` around 24h, and
`meta.thread_id == "smoke"`.

### 9.5 Guest token can read/list but not write

```bash
curl -fsS -H "X-Vault-Token: $guest_token" \
  "$BAO_ADDR/v1/ampclone/metadata?list=true"

# This should return 403.
curl -sS -o /dev/null -w '%{http_code}\n' \
  -H "X-Vault-Token: $guest_token" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/ampclone/data/should-fail" \
  -d '{"data":{"value":"nope"}}'
```

Expected: list succeeds, write returns `403`.

### 9.6 Revoke the guest token

```bash
curl -fsS -H "X-Vault-Token: $BAO_TOKEN" \
  -H 'Content-Type: application/json' \
  -X POST "$BAO_ADDR/v1/auth/token/revoke-accessor" \
  -d "{\"accessor\":\"$guest_accessor\"}"
```

After this, the guest token should fail `lookup-self`.

### 9.7 Broker and VM

1. Start Ampclone with `SECRETS_BACKEND=openbao`.
2. Confirm `GET /api/settings` reports `secretsBackend: "openbao"` and
   `secretsReady: true`.
3. Start a VM and confirm `/etc/amp/secrets-token` was installed.
4. In the VM:

   ```bash
   amp-secret list
   amp-secret get ampclone-smoke
   ```

5. Destroy the VM and confirm its guest token accessor was revoked.

## 10. Rotating the app token

The app token is periodic and renewable. If it is compromised or needs rotation:

1. Use the recovery procedure on the production host (the root token is revoked).
2. Re-run `scripts/openbao/openbao-ampclone-token.sh` as described in
   `~/nix-config/README.md`. It requires a root token or the
   temporary unauthenticated generate-root recovery path.
3. Update the Ampclone token file/credential.
4. Restart Ampclone.

Do **not** re-run `bao operator init`. Re-running
`tools/openbao-bootstrap.sh` in this repo creates a new app token and is intended
for fresh deployments only; use the nix-config rotation script on the production host.

## 11. Troubleshooting

| Symptom | Cause |
| --- | --- |
| `503 sealed` | OpenBao is sealed. Check `bao status` and `systemctl status openbao-auto-unseal`. |
| `http: server gave HTTP response to HTTPS client` | `BAO_ADDR` is missing or uses `https://`. Use `http://127.0.0.1:8200`. |
| `403 permission denied` on KV | Wrong token, wrong mount, or the policy is not attached. |
| `404 no handler for route` | KV mount `ampclone` is not enabled or `OPENBAO_KV_MOUNT` is wrong. |
| Guest token invalid | Token expired or was revoked. Mint a new guest token on VM start/resume. |
| `secretsReady: false` | OpenBao unreachable/sealed, or the app token is invalid. |
| Auto-unseal fails with `exec: sh not found` | The service PATH is missing `sh`; the nix-config unit now adds bash/coreutils. |
| Auto-unseal fails with `error expanding config path` | `HOME` is unset; the nix-config unit sets `HOME=/root` and `BAO_CONFIG_PATH=/dev/null`. |
| Auto-unseal tries HTTPS | `BAO_ADDR` is unset; the nix-config unit sets it to `http://127.0.0.1:8200`. |

## 12. Logging and tracing

Ampclone emits structured JSON logs for secret access and OpenBao backend calls.
The secret audit fields are:

- `component: "secrets"`
- `traceId`, `actor` (`ui`, `broker`, or `system`), and `threadId` when known
- `action` (`get`, `list`, `create`, `reveal`, `token.issue`, `token.revoke`, …)
- `secretName`, `outcome` (`ok`, `denied`, `error`), `statusCode`, `durationMs`
- `error` / `detail` for non-secret diagnostic context

Secret values, app/guest tokens, token accessors, and request bodies are never
logged. The app uses a Pino logger with defensive redaction paths for those
fields.

Correlation:

- Every Fastify response includes `x-request-id` (the same value appears as
  `reqId` in Fastify's request logs, which also include `remoteAddress`).
- Broker responses include `x-trace-id`.
- The same trace id is stored in the durable audit row.
- Set `LOG_LEVEL=debug` to log each OpenBao HTTP request’s method, path, status,
  duration, and trace id. Values and tokens are not included.

Durable audit:

- SQLite table `secret_audit` keeps 30 days / 50k events (whichever is smaller).
- `GET /api/secret-audit?limit=50&secret=NAME&threadId=ID&actor=broker&outcome=error`
  returns recent events.
- The **Secrets** page has a **Recent secret access** section.

Useful commands on the production host:

```bash
# Follow all secret-access events
journalctl --user -u ampclone -f | jq 'select(.component == "secrets")'

# Show denied/error events from the last hour
journalctl --user -u ampclone --since '1 hour ago' \
  | jq 'select(.component == "secrets" and .outcome != "ok")'
```

For a system-level service, use `journalctl -u ampclone` instead. OpenBao also
supports its own audit devices; enable one as an independent audit trail. The
Ampclone audit table is convenient for the app/UI, not a replacement for OpenBao
audit.

## 13. Security rules

- Never give Ampclone or a VM the root token.
- The app token can read/write all `ampclone/*` values and mint guest tokens.
  Protect it like a password.
- Guest tokens are read-only, orphaned, and periodic. They can read all secrets
  in the mount.
- Keep OpenBao bound to `127.0.0.1`. Do not expose `8200` on the LAN.
- Do not put the root token in sops. If a root token is needed for recovery, use
  the unseal keys and the documented temporary recovery procedure, then revoke
  the root token again.
- Keep Raft backups and sops unseal keys separate. Test restore before relying
  on it.
- OpenBao is MPL-2.0 (OSI-approved, not MIT/GPL). Running it unmodified as a
  service is fine.

## 14. NixOS files involved

- `modules/nixos/openbao/openbao.nix` — OpenBao service, loopback listener, Raft,
  and auto-unseal unit.
- `modules/nixos/openbao/default.nix` — enables `services.openbao.autoUnseal`.
- `scripts/openbao/openbao-bootstrap.sh` — first-time init/unseal/bootstrap helper.
  **Do not run on an initialized cluster.**
- `scripts/openbao/openbao-ampclone-token.sh` — creates/rotates the Ampclone app
  token and ensures the mount/policies/role exist.
- `secrets/secrets.yaml` — contains `openbao/unseal_keys` and
  `openbao/app_token`.

## 15. Open decisions

- The loopback broker and `amp-secret` CLI are kept; guests do not talk to the
  full OpenBao API directly.
- The Ampclone Secrets UI remains the single pane of glass.
- Add per-thread/per-secret paths later if VMs should not see every secret.
- Use AppRole instead of a periodic app token if rotation needs to be fully
  automated later.

## 16. References

- [`docs/openbao-ampclone-handoff.md`](../openbao-ampclone-handoff.md) — raw
  current-state handoff from the host setup.
- [`docs/openbao-handoff.md`](../openbao-handoff.md) — earlier design/bootstrap
  plan. **Historical; superseded.** Do not follow its `bao operator init` or
  bootstrap steps on the production host.
- [`tools/openbao-bootstrap.sh`](../../tools/openbao-bootstrap.sh) — fresh-instance
  bootstrap helper. Do not run against the existing production cluster.
