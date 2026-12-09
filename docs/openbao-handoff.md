# OpenBao backend handoff

> **Historical design document — superseded.**
> OpenBao on the production host is already initialized, unsealed, and provisioned, and the
> initial root token has been revoked. Do **not** run `bao operator init` or the
> bootstrap steps in this document against that cluster. See
> [`docs/openbao/README.md`](openbao/README.md) for current operations and the
> raw host handoff, and `~/nix-config/README.md` for recovery.

This document describes how to add **OpenBao** as the secret backend for Ampclone,
including the NixOS service setup, the one-time bootstrap, and the code changes needed
on the Ampclone side.

## Status

- The current implementation is a self-contained **local** secret store: encrypted SQLite
  values, a host loopback broker, a per-VM `amp-secret` CLI, and a git credential helper.
- Unit tests and the real-KVM acceptance suite pass for that local backend.
- OpenBao is now wired into the app via the `SecretStore` abstraction. This document is
  retained as the design record; see [`docs/openbao/README.md`](openbao/README.md) for
  current operations.
- The local backend remains the zero-ops fallback and stays supported.

## Target architecture

```
Ampclone host
  ├─ React Secrets UI / Fastify /api/secrets
  │    └─ SecretStore (local | openbao)
  │         └─ OpenBao KV v2 via 127.0.0.1:8200
  │              └─ app token: kv admin + create guest tokens
  │
  ├─ loopback broker (127.0.0.1:SECRETS_PORT)
  │    ├─ validates guest OpenBao token via /auth/token/lookup-self
  │    ├─ reads KV with that guest token
  │    └─ renews the guest token when it is near expiry
  │
  └─ QEMU guestfwd 10.0.2.100:3127 → broker
       └─ guest /usr/local/bin/amp-secret
            └─ uses /etc/amp/secrets-token (OpenBao token)
```

Why keep the broker instead of pointing guests directly at OpenBao?

- The `amp-secret` API (`list`, `get NAME`) and git helper stay stable.
- The guest only reaches one small allowlisted endpoint, not the entire OpenBao API.
- OpenBao still performs token validation, policy enforcement, and audit.
- OpenBao can stay bound to `127.0.0.1`; guests never get direct host networking.

The broker becomes a name-mapping proxy, not a secret store.

## 1. NixOS OpenBao service

`nixpkgs` has `pkgs.openbao` (main program `bao`) and `services.openbao`.

A minimal single-node setup with Raft storage:

```nix
{ config, pkgs, ... }:
{
  services.openbao = {
    enable = true;
    settings = {
      ui = true;

      # Loopback only. Do not bind 0.0.0.0 unless you put TLS + auth in front.
      listener.default = {
        type = "tcp";
        address = "127.0.0.1:8200";
        tls_disable = true;
      };

      api_addr = "http://127.0.0.1:8200";
      cluster_addr = "http://127.0.0.1:8201";

      storage.raft = {
        path = "/var/lib/openbao";
        node_id = config.networking.hostName;
      };
    };
  };

  # Optional: keep the UI/API off the LAN. Loopback needs no firewall rule.
  # networking.firewall.allowedTCPPorts = [ 8200 8201 ]; # only if remote access is intended
}
```

Notes:

- `services.openbao` uses a hardened service unit and state under `/var/lib/openbao`.
- The module does **not** auto-unseal by default. After every reboot, unseal OpenBao with
  your threshold of unseal keys (see below).
- If you need the OpenBao UI from another machine, put it behind a TLS reverse proxy with
  authentication. Do not expose port 8200 directly.
- If Ampclone runs in a container, the app's `127.0.0.1` is not the host's `127.0.0.1`.
  Either run OpenBao in the same compose network, use host networking for the app, or
  expose OpenBao on a private bridge address with TLS and firewall rules.
- Raft storage gives you `bao operator raft snapshot save/restore`. File storage may be
  simpler but has a less convenient backup API.

## 2. Initialize and unseal (fresh deployments only)

> **Do not run these commands on the production host.** That cluster is already initialized with
> 5 unseal shares / threshold 3, auto-unseal is configured, and the root token is
> revoked. Running `bao operator init` again would destroy the existing state. See
> [`docs/openbao/README.md`](openbao/README.md) for recovery.

The commands below are retained for a **fresh** OpenBao deployment:

```bash
export BAO_ADDR=http://127.0.0.1:8200

bao operator init -key-shares=5 -key-threshold=3
# Store the unseal keys offline and the initial root token separately.
# Do not put the root token in Ampclone.

bao operator unseal   # repeat with 3 different unseal keys
bao status            # should say Sealed: false
```

After the root token has been used for bootstrap, keep it offline or revoke it.

### Optional auto-unseal trade-off

If you want the host to come up unattended, a systemd oneshot can call
`bao operator unseal` with keys from a root-only file or systemd credentials/TPM.
That puts unseal material on the host, which weakens the “keys are offline” model.
For a single-user homelab it may be an acceptable trade; make the choice explicitly.

## 3. Bootstrap KV, policies, and the token role (fresh deployments only)

> **Do not run this against the production host.** The mount/policies/role already exist and the
> app token is managed in sops. `tools/openbao-bootstrap.sh` creates a **new app
> token** and expects a root/sudo token. Use the nix-config
> `scripts/openbao/openbao-ampclone-token.sh` for rotation instead.

For a fresh deployment, run the helper in this repo:

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN=<initial-root-token>
./tools/openbao-bootstrap.sh
```

It is idempotent for the mount/policies/role and prints a **new app token** at the end.
Store that token for Ampclone. Re-running rotates the app token.

What it creates:

- KV v2 mount at `ampclone`.
- `ampclone-guest` policy: read/list on `ampclone/data/*` and `ampclone/metadata*`,
  plus `auth/token/lookup-self` and `auth/token/renew-self`.
- `ampclone-app` policy: full KV access on `ampclone/*`, plus token role use and
  accessor revocation.
- Token role `ampclone-guest` with `orphan=true`, `period=24h`, `token_ttl=24h`.
- An app token with `ampclone-app`, orphaned and periodic (default `720h`).

### Why a token role instead of creating orphan tokens directly

- Orphan/periodic token creation normally needs `sudo`/root.
- A token role stores the orphan/period settings once and limits the policy to
  `ampclone-guest`.
- The app token only needs `create`/`update` on
  `auth/token/create/ampclone-guest`; it cannot mint arbitrary policies.
- Guest tokens are orphaned, so revoking or rotating the app token does not invalidate
  every running VM. Ampcclone explicitly revokes a VM’s accessor on delete/reset.

### Resulting paths

| Purpose | OpenBao path |
| --- | --- |
| Secret value | `ampclone/data/<NAME>` |
| Secret metadata (description, timestamps) | `ampclone/metadata/<NAME>` |
| List names | `GET /v1/ampclone/metadata?list=true` |
| Delete all versions | `DELETE /v1/ampclone/metadata/<NAME>` |
| Create guest token | `POST /v1/auth/token/create/ampclone-guest` |
| Validate guest token | `GET /v1/auth/token/lookup-self` |
| Renew guest token | `POST /v1/auth/token/renew-self` |
| Revoke guest token | `POST /v1/auth/token/revoke-accessor` |
| Renew app token | `POST /v1/auth/token/renew-self` |

The KV value payload should be:

```json
{
  "data": { "value": "<secret>" },
  "custom_metadata": { "description": "GitHub PAT for pushes" }
}
```

`custom_metadata` lets the UI list descriptions without reading values.

## 4. Ampclone configuration

Add these to `.env` / `.env.example`:

```dotenv
# Secret backend: local or openbao
SECRETS_BACKEND=openbao

# OpenBao API. Bind OpenBao to loopback and leave TLS disabled only on loopback.
OPENBAO_ADDR=http://127.0.0.1:8200
OPENBAO_TOKEN_FILE=/run/secrets/ampclone-openbao-token
# or for local development:
# OPENBAO_TOKEN=hvs....

# KV v2 mount and token role/policy created by tools/openbao-bootstrap.sh
OPENBAO_KV_MOUNT=ampclone
OPENBAO_GUEST_POLICY=ampclone-guest
OPENBAO_GUEST_ROLE=ampclone-guest

# Guest token lifetime. The broker renews tokens near expiry while a VM is active.
OPENBAO_TOKEN_TTL=24h
OPENBAO_TOKEN_PERIOD=24h

# Optional namespace (OpenBao Enterprise / namespaces)
# OPENBAO_NAMESPACE=

# Optional app-token renewal interval (seconds); 0 disables the timer.
OPENBAO_APP_TOKEN_RENEW_SECONDS=21600
```

The app token is privileged. Prefer a systemd credential or root-only file over a
plaintext environment variable. Example when Ampclone is a NixOS systemd service:

```nix
systemd.services.ampclone.serviceConfig = {
  LoadCredential = [
    "openbao-token:/run/secrets/ampclone-openbao-token"
  ];
  Environment = [
    "SECRETS_BACKEND=openbao"
    "OPENBAO_ADDR=http://127.0.0.1:8200"
    "OPENBAO_TOKEN_FILE=%d/openbao-token"
    "OPENBAO_KV_MOUNT=ampclone"
    "OPENBAO_GUEST_POLICY=ampclone-guest"
    "OPENBAO_GUEST_ROLE=ampclone-guest"
    "OPENBAO_TOKEN_TTL=24h"
    "OPENBAO_TOKEN_PERIOD=24h"
  ];
};
```

For a manual `pnpm start`, export `OPENBAO_TOKEN` or point
`OPENBAO_TOKEN_FILE` at a `chmod 600` file.

## 5. Ampclone code changes

The current local backend should be wrapped behind a `SecretStore` interface, and the
OpenBao implementation selected by `SECRETS_BACKEND` (or auto-selected when
`OPENBAO_ADDR` is set).

### 5.1 New `SecretStore` interface

Suggested contract (`server/src/secret-store.ts`):

```ts
export interface GuestCredential {
  token: string;
  accessor?: string;
}

export interface SecretStore {
  readonly kind: 'local' | 'openbao';

  list(): Promise<Secret[]>;
  get(id: string): Promise<Secret | null>;
  getByName(name: string): Promise<Secret | null>;
  reveal(id: string): Promise<string>;

  create(input: SecretInput): Promise<Secret>;
  update(id: string, patch: SecretPatch): Promise<Secret | null>;
  delete(id: string): Promise<boolean>;

  valuesForRedaction(): Promise<{ name: string; value: string }[]>;

  issueGuestCredential(threadId: string): Promise<GuestCredential>;
  revokeGuestCredential(accessor: string): Promise<void>;
  validateGuestToken(token: string): Promise<{ threadId: string } | null>;
  guestList(token: string): Promise<Array<{ name: string; description: string; updatedAt?: number }>>;
  guestGet(token: string, name: string): Promise<string | null>;
  recordGuestUse(name: string, threadId: string): Promise<void>;

  health(): Promise<{ ok: boolean; detail?: string }>;
  close?(): Promise<void>;
}
```

IDs:

- Local mode: `Secret.id` is the SQLite UUID.
- OpenBao mode: `Secret.id` can be the secret name. Names are already restricted to
  `[A-Za-z_][A-Za-z0-9_]{0,127}`, which is URL-safe.
- Renames must read the old value, write the new name, then delete the old metadata.

### 5.2 Extract local crypto

Move these from `server/src/secrets.ts` into `server/src/secret-crypto.ts`:

- `ensureSecretsMasterKey()`
- `encryptValue()` / `decryptValue()`
- `secretTokenForThread()` (HMAC guest token for local mode)

Then wrap the existing DB helpers in `server/src/local-secret-store.ts`. The local
backend keeps its current behavior and tests.

### 5.3 New OpenBao store

Add `server/src/openbao.ts` implementing `SecretStore` with plain `fetch` (no SDK
dependency required). Suggested methods:

- `request(token, method, path, body?)` with `X-Vault-Token` and optional
  `X-Vault-Namespace`.
- `listKeys(token)` → `GET /v1/<mount>/metadata?list=true`.
- `readMetadata(token, name)` → `GET /v1/<mount>/metadata/<name>`.
- `readValue(token, name)` → `GET /v1/<mount>/data/<name>`.
- `writeValue(token, name, value, description)` → `POST /v1/<mount>/data/<name>`.
- `updateMetadata(token, name, description)` → `POST /v1/<mount>/metadata/<name>`.
- `deleteMetadata(token, name)` → `DELETE /v1/<mount>/metadata/<name>`.
- `issueGuestCredential(threadId)` → `POST /v1/auth/token/create/<guestRole>` with
  `{ meta: { thread_id }, display_name: "ampclone-<threadId>" }`.
- `validateGuestToken(token)` → `GET /v1/auth/token/lookup-self`;
  read `data.meta.thread_id`, `data.ttl`, `data.period`, `data.renewable`.
- `guestList(token)` → list keys and metadata **with the guest token**.
- `guestGet(token, name)` → read the value **with the guest token**.
- `revokeGuestCredential(accessor)` → `POST /v1/auth/token/revoke-accessor`.
- `valuesForRedaction()` → cache values for ~10–15s; invalidate on create/update/delete
  and refresh on a timer. Do not read every secret on every tool call.
- `health()` → `lookup-self` with the app token.

Map OpenBao metadata timestamps (`created_time`, `updated_time`) into
`Secret.createdAt` / `updatedAt`.

### 5.4 Last-used tracking

OpenBao audit logs are the long-term answer, but the UI currently wants
`lastUsedAt` / `useCount`. Keep a small non-sensitive SQLite table:

```sql
CREATE TABLE IF NOT EXISTS secret_usage (
  name TEXT PRIMARY KEY,
  last_used_at INTEGER,
  last_thread_id TEXT,
  use_count INTEGER NOT NULL DEFAULT 0
);
```

The broker updates it after each successful guest read. Local mode can keep using the
existing columns in `secrets`, or switch to this table for consistency.

### 5.5 Broker changes

`server/src/secrets.ts` currently:

- authenticates guests with a local HMAC token,
- reads/decrypts local SQLite values,
- installs `/usr/local/bin/amp-secret`.

Change it to:

1. Validate the guest credential through `store.validateGuestToken(token)`.
2. Confirm the thread still exists.
3. Use `store.guestList(token)` / `store.guestGet(token, name)` so OpenBao sees the
   guest token and enforces policy/audit.
4. Call `store.recordGuestUse(name, threadId)`.
5. Keep the same `/v1/secrets` and `/v1/secrets/:name` response shapes so
   `amp-secret` does not change.

Guest token renewal:

- `validateGuestToken` can renew via `renew-self` when `ttl` is below half the period
  (e.g. below 12h for a 24h period). This keeps active VMs alive without a separate timer.
- A VM that is idle longer than the period will need a new token. Mint a fresh token on
  every start/resume, so this is normally invisible.

### 5.6 Helper installation and VM lifecycle

`installSecretHelper()` should ask the store for a guest credential:

```ts
const credential = await store.issueGuestCredential(thread.id);
// write credential.token to /etc/amp/secrets-token
// return credential.accessor
```

Changes in `server/src/vm/manager.ts`:

- Add `secretAccessor?: string` to `VmMeta`.
- On startup/resume, mint a token and install it. For OpenBao mode, always reinstall
  (do not reuse the local-mode `helper-version` shortcut, because the token rotates).
- After a successful install, store the new accessor in `meta.json`, then revoke the
  previous accessor (revoke **after** the new token is working).
- On `destroy()` and `reset()`, revoke the stored accessor before deleting `meta.json`.
- On adopted running VMs after an app crash, reconcile can mint a new token and
  reinstall over SSH.

The guest CLI and git helper do not change: the token in `/etc/amp/secrets-token` is
opaque to `/usr/local/bin/amp-secret`; it just sends it to the broker.

### 5.7 Routes, settings, and UI

- `routes/secrets.ts` calls `secretStore` instead of `db.ts`/`encryptValue`.
- `routes/settings.ts` returns:
  - `secretsBackend`: `'local' | 'openbao'`
  - `secretsReady`: store health (OpenBao reachable/unsealed, or local store ready)
  - `secretCount`: `await store.count()`
- The Settings page shows the selected backend and readiness.
- The Secrets page shows a backend badge and a clear error when OpenBao is sealed
  or the app token is invalid.

### 5.8 Startup and shutdown

In `server/src/index.ts`:

1. `await initSecretStore()` before starting the broker.
2. Start the broker as today; it now delegates to the store.
3. For OpenBao, start the app-token renewal timer (every
   `OPENBAO_APP_TOKEN_RENEW_SECONDS`, default 6h) and log a warning if `renew-self`
   fails.
4. Health response should include `secretsBackend` and `secretsReady`.
5. On shutdown, stop the renewal timer and close the store.

Do **not** fail the whole app if OpenBao is sealed or unreachable. The chat UI and VMs
should still work; `/api/secrets` and the broker should return a clear 503-style error,
and `secretsReady` should be false.

## 6. Security and operational notes

- **License:** OpenBao is MPL-2.0 (OSI-approved; file-level copyleft). It is not MIT/GPL.
  Running it unmodified as a service is fine.
- **App token scope:** The app token can read/write all `ampclone/*` values and mint
  guest tokens via the limited role. Do not use the root token.
- **Guest token scope:** Guest tokens are orphaned, periodic (24h by default), limited to
  `ampclone-guest` (read/list), and cannot write secrets.
- **All VMs see all secrets** unless you later add per-secret/per-thread paths. This
  matches the current single-user model. If a VM is compromised, it can exfiltrate any
  secret through allowed egress.
- **Unseal keys** are the recovery boundary. Store them offline, separately from the
  Raft snapshots.
- **Backups:** take periodic Raft snapshots, copy them off-host, and test restore.
  `bao operator raft snapshot save <file>` requires an authenticated token.
- **Audit:** consider `bao audit enable file file_path=/var/log/openbao/audit.log`
  with permissions that allow the OpenBao service to append. Audit logs contain token
  metadata and paths, not secret values.
- **Token rotation:** to rotate the app token, create a new one, update the credential
  file, restart Ampclone, and revoke the old token. The old guest tokens are orphaned
  and remain until their TTL or until Ampclone revokes their accessors.
- **TLS:** loopback plain HTTP is acceptable when the app and OpenBao share a host and
  network namespace. Use TLS if they communicate over any network.
- **Docker/container:** the current app and QEMU run in one container; OpenBao must be
  reachable from that container. A sidecar with a private network is cleaner than
  exposing the host's loopback.

## 7. Testing plan

1. **Unit: OpenBao client/store** — fake HTTP server implementing KV v2 metadata/data,
   token role creation, lookup-self, renew-self, and revoke-accessor. Verify:
   - CRUD and rename
   - list/description/timestamps
   - guest token issuance, validation, list/get with guest token
   - token revocation
   - value cache invalidation
2. **Unit: local backend** — existing tests must continue to pass.
3. **Unit: broker** — inject a fake `SecretStore` and assert:
   - 401 for missing/invalid tokens
   - 404 for unknown secrets
   - list/get response shape is unchanged
   - use tracking is updated
4. **KVM acceptance (default)** — keep the current local-backend secrets test.
5. **KVM acceptance (OpenBao mode, optional)** — start a mock OpenBao on the host,
   set `SECRETS_BACKEND=openbao`, and assert the guest helper gets a guest token and can
   list/get through the broker. This validates the manager/token/helper wiring.
6. **Manual smoke** — with a real OpenBao:
   ```bash
   curl -s -H "X-Vault-Token: $OPENBAO_TOKEN" \
     "$OPENBAO_ADDR/v1/ampclone/metadata?list=true"
   ```
   Then add a secret in the UI, run `amp-secret get NAME --raw` in a VM, update the
   secret, and fetch again without rebooting.

## 8. Implementation checklist

- [ ] Add OpenBao env/config parsing (`server/src/config.ts`).
- [ ] Add `SecretStore` interface and backend selection.
- [ ] Extract local crypto; implement `LocalSecretStore`.
- [ ] Implement `OpenBaoStore` (fetch client, token role, cache, health).
- [ ] Refactor broker and helper installer to use the store.
- [ ] Add `secretAccessor` to VM meta; revoke on destroy/reset.
- [ ] Update routes/settings/index/agent redaction.
- [ ] Update shared `Settings` usage in the UI.
- [ ] Add `secret_usage` table.
- [ ] Add unit tests (OpenBao fake + broker).
- [ ] Add optional KVM OpenBao-mode test.
- [ ] Update `.env.example`, `docker-compose.yml`, README, and this doc.
- [ ] Add `tools/openbao-bootstrap.sh` (already present).
- [ ] Decide on unseal automation and document the chosen trade-off.

## 9. Open decisions

- **App authentication:** periodic token (simple, current plan) vs AppRole (better
  rotation, more moving parts). AppRole would avoid storing a long-lived token.
- **Unseal:** manual after reboot vs host-local auto-unseal. This is the biggest
  operational/security trade-off.
- **Direct guest API vs broker:** the plan keeps the broker. Going direct removes the
  custom broker but exposes the full OpenBao API to guests (still policy-limited).
- **Per-thread isolation:** all VMs currently share one read policy. Per-thread paths
  and policies would be a later enhancement.
- **UI:** keep Ampclone’s Secrets page (thin wrapper) or link to OpenBao’s own UI.
  The plan keeps the Ampclone page so the app remains the single pane of glass.

## 10. Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| `403 permission denied` on KV | mount name/policy mismatch, or app token not attached to `ampclone-app` |
| `404 no handler for route` | KV mount not enabled, or wrong `OPENBAO_KV_MOUNT` |
| `503 sealed` | OpenBao rebooted and needs unseal |
| `amp-secret: no broker token found` | helper install failed; check VM log and `systemctl status` for Ampclone |
| `amp-secret: Invalid or missing thread token` | guest token expired/revoked, or broker cannot reach OpenBao |
| `secretsReady: false` | OpenBao unreachable/unsealed, or app token invalid |
| Secret change not visible in VM | check the broker is using the guest token; if direct OpenBao later, check token policy |
| App token expired | re-run the token creation step and update `OPENBAO_TOKEN_FILE` |

## Appendix: local fallback

`SECRETS_BACKEND=local` must keep working without OpenBao. It uses:

- `data/secrets/master.key` (or `SECRETS_MASTER_KEY`),
- AES-256-GCM values in `ampclone.db`,
- HMAC-derived guest tokens,
- the same broker and `amp-secret` CLI.

This is useful for development, tests, and users who do not want to operate OpenBao.
