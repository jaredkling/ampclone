# Klamp

A self-hosted, single-user take on [ampcode.com](https://ampcode.com): long-running agent
threads, each in its own disposable KVM virtual machine, with a chat UI, terminal, file
browser, artifacts shelf, reverse-proxied "portals", cost tracking, and a PWA frontend.

Built for a Linux host with `/dev/kvm`. No SaaS account is required — model calls go
through [OpenRouter](https://openrouter.ai).

## What you get

- **Threads are VMs.** Each thread boots a Debian 12 sandbox under QEMU/KVM. The agent
  only has a shell inside the guest; the host runs a small SSH/SFTP bridge.
- **Copy-on-write disks.** A prepared Debian base image is shared read-only. Every thread
  gets a qcow2 overlay, so new sandboxes take seconds and only use disk for changed blocks.
- **Host-isolated networking.** Thread VMs use QEMU `restrict=on`, so the guest cannot reach
  the host or the internet directly. Egress is limited to an HTTP(S) proxy that only allows
  public 80/443 destinations. The agent still gets apt/npm/git/curl/Node access through
  `HTTP_PROXY`/`HTTPS_PROXY`, while host services and cloud metadata endpoints stay blocked.
- **Aggressive lifecycle.** Idle VMs are suspended (RAM + CPU released, state saved into
  the overlay) and resume in a couple of seconds. You can also cold-shutdown, reset the
  disk, or delete the thread. All VM writes are persisted.
- **Terminal, files, artifacts.** One click to a real shell (xterm.js over SSH), a file
  browser/editor over SFTP, and a separate artifacts gallery for final deliverables:
  interactive HTML plans/documentation, screenshots, reports, images, and recordings.
- **Portals.** Expose any port listening in the VM at
  `http://<thread>-<port>.localhost:3000` (configurable). HTTP and WebSocket traffic are
  proxied. Accessing a portal wakes a suspended VM.
- **Cost estimates and usage.** Live OpenRouter pricing is used for per-turn estimates;
  actual cost/token usage is recorded per message, run, thread, model, and day.
- **Model providers.** Choose an OpenRouter model, or opt in to [ChatGPT plan access](docs/chatgpt-plan.md) on a private, self-hosted instance. OpenRouter keys are stored locally or supplied via `OPENROUTER_API_KEY`.
- **Secret manager.** Store GitHub tokens, API keys, and passwords in the web UI. Values are
  encrypted at rest and fetched by every VM at runtime over a host-only broker; nothing is
  baked into the sandbox image. VMs get an `klamp-secret` CLI and an automatic git credential
  helper.
- **PWA.** Installable app shell, service worker, mobile layout.

## Architecture

```
                          ┌───────────────────────────── host ─────────────────────────────┐
  browser / PWA ─────────▶│ Fastify + React build (port 3000)                               │
   │  REST, SSE, WS       │   ├─ agent loop ──▶ OpenRouter (chat completions + tools)       │
   │  portal subdomains   │   ├─ SQLite (threads, messages, runs, usage, artifacts, portals)│
   │                      │   ├─ SSH/SFTP bridge (ssh2)                                     │
   │                      │   └─ portal reverse proxy (HTTP + WS)                         │
   │                      │            │                                                  │
   │                      │            ▼                                                  │
   │                      │   QEMU/KVM VM per thread                                       │
   │                      │     ├─ slirp: restrict=on + hostfwd (SSH/portals)              │
   │                      │     ├─ guestfwd → per-connection bridge → public-only proxy    │
   │                      │     ├─ virtio disk: thread overlay.qcow2 → prepared base      │
   │                      │     ├─ cloud-init seed ISO (SSH key, hostname, proxy env)     │
   │                      │     └─ QMP socket: snapshots, ACPI power, port forwards       │
   └──────────────────────┴────────────────────────────────────────────────────────────────┘
```

- **Server:** TypeScript, Fastify, `node:sqlite`, `ssh2`, `ws`, OpenRouter over `fetch`.
- **Web:** React, Vite, TanStack Query, xterm.js, react-markdown.
- **State:** `data/` contains the SQLite DB, base images, per-thread VM disks, and artifacts.
- **Lifecycle:** the VM manager serialises starts/suspends with per-thread locks, reconciles
  state after a restart, and suspends idle VMs on a timer.

### Why not Effect / Alchemy?

Effect is a good fit for effectful workflows, but this project is dominated by long-lived
process orchestration, streaming SSE, and a straightforward request/response API. A small
amount of explicit mutex/state handling keeps the code approachable and avoids making every
contributor learn an effect system. Alchemy is aimed at deploying resources to cloud
providers; the VM substrate here is local QEMU/KVM, so it adds indirection without solving a
problem. If the app grows, Effect Services would be a reasonable upgrade.

## Requirements

- Linux x86-64 with KVM (`/dev/kvm`, nested virtualization if inside a VM)
- `qemu-system-x86_64`, `qemu-img`
- `mkisofs` (genisoimage on Debian/Ubuntu)
- Node.js 22.5+ (24 recommended — it ships a stable `node:sqlite`) and pnpm 10/12
- ~2GB disk for the prepared base image + room for thread overlays and artifacts

On NixOS, for example:

```nix
environment.systemPackages = with pkgs; [ nodejs_24 pnpm qemu_kvm genisoimage git ];
users.users.YOU.extraGroups = [ "kvm" ];
```

## Quick start (native)

```bash
cp .env.example .env
# put OPENROUTER_API_KEY=sk-or-... in .env, or add it later in Settings

pnpm install
pnpm dev        # API on :3000, Vite on :5175
```

Open http://127.0.0.1:5175. For a production-style local run:

```bash
pnpm build
pnpm start      # serves the built UI and API on http://localhost:3000
```

The first thread downloads the Debian cloud image (~350MB) and prepares a reusable base
image with git, Node, Python, build tools, ripgrep, etc. That takes a few minutes once.
Subsequent threads start from CoW overlays in seconds.

## Docker Compose

```bash
cp .env.example .env
# add OPENROUTER_API_KEY
docker compose up -d --build
```

Open http://localhost:3000. The compose file passes through `/dev/kvm` and persists
`./data` into `/data`. Give the container enough memory/CPU for your VMs; VM memory is
allocated per running sandbox (default 4GB each).

Notes:

- `stop_grace_period` is set so containers can suspend VMs cleanly on `docker stop`.
- If `/dev/kvm` is unavailable, QEMU will fail to start; the app health endpoint reports
  `qemu` status and VM logs are in `data/vms/<thread>/qemu.log`.
- The container runs QEMU with user-mode networking; no host TAP/bridge setup is needed.

## Configuration

Copy `.env.example` to `.env`. The important knobs:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHATGPT_PLAN_ENABLED` | `0` | Opt-in [ChatGPT plan access](docs/chatgpt-plan.md) |
| `OPENROUTER_API_KEY` | — | Env key (takes precedence over the key saved in Settings) |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter-compatible endpoint |
| `APP_PORT` | `3000` | Listen port |
| `PUBLIC_PORT` | `APP_PORT` | Port used in portal URLs when behind a proxy |
| `BIND_HOST` | `127.0.0.1` | `0.0.0.0` when using Docker or LAN access |
| `PORTAL_DOMAIN` | `localhost` | Portal host suffix |
| `PORTAL_SCHEME` | `http` | Scheme for portal URLs |
| `TLS_CERT` / `TLS_KEY` | — | Optional direct HTTPS |
| `VM_VCPU` / `VM_RAM_MB` | `4` / `4096` | Defaults for new threads |
| `VM_DISK_GB` | `20` | Virtual disk size for the prepared base |
| `VM_IDLE_SUSPEND_SECONDS` | `600` | Auto-suspend idle VMs (0 disables; also editable in Settings) |
| `GUEST_PROXY_ENABLED` | `1` | `restrict=on` + host-side HTTP(S) egress proxy |
| `GUEST_PROXY_PORT` | `3129` | Loopback port for the proxy. Keep stable across restarts; adopted VMs dial it |
| `GUEST_PROXY_ALLOWED_PORTS` | `80,443` | Destination ports the proxy permits |
| `SECRETS_ENABLED` | `1` | Host secrets broker available to VMs |
| `SECRETS_PORT` | `3130` | Loopback port for the broker. Keep stable across restarts |
| `SECRETS_GUEST_PORT` | `3127` | Guest-side guestfwd port for the broker |
| `SECRETS_MASTER_KEY` | — | Optional local-backend encryption passphrase; otherwise `DATA_DIR/secrets/master.key` is generated |
| `SECRETS_BACKEND` | `local` | `local` or `openbao` (auto-selects OpenBao when `OPENBAO_ADDR` is set) |
| `OPENBAO_ADDR` | — | OpenBao API, e.g. `http://127.0.0.1:8200` |
| `OPENBAO_TOKEN_FILE` / `OPENBAO_TOKEN` | — | Privileged app token (prefer a root-only file or systemd credential) |
| `OPENBAO_KV_MOUNT` | `klamp` | KV v2 mount containing Klamp secrets |
| `OPENBAO_GUEST_POLICY` / `OPENBAO_GUEST_ROLE` | `klamp-guest` | Read-only guest policy and token role |
| `GITHUB_OAUTH_CLIENT_ID` | — | Optional GitHub OAuth App client ID (or set it in Settings) |
| `GITHUB_OAUTH_SCOPES` | `repo workflow` | Scopes for device flow; `workflow` allows pushing GitHub Actions files |
| `GITHUB_OAUTH_REFRESH_INTERVAL_MS` | `300000` | Background token refresh check interval |
| `DATA_DIR` | `./data` | Persistent state |

`GUEST_PROXY_ALLOW_PRIVATE=1` and `GUEST_PROXY_ALLOW_HOSTS` exist for tests/development
only; they weaken the sandbox boundary. Leave them unset in normal use.

The Settings page can change the default model, idle timeout, default VM resources, and
the OpenRouter key. VM resources only apply to newly created threads.

## Portals and remote access

By default a portal at VM port 3000 is available at:

```
http://<threadslug>-3000.localhost:3000
```

`*.localhost` resolves to loopback in modern browsers, which is ideal for desktop use.
Portal requests count as activity and wake a suspended VM. Hostnames encode the thread and
guest port, so apps with absolute asset paths and client-side routing work normally.

To access the app from a phone or another machine, put it behind a reverse proxy with a
wildcard DNS name and HTTPS. Example with Caddy (wildcard TLS requires a DNS challenge):

```caddyfile
klamp.example.com, *.klamp.example.com {
  tls {
    dns cloudflare {env.CF_API_TOKEN}
  }
  reverse_proxy 127.0.0.1:3000
}
```

Then run Klamp with:

```dotenv
BIND_HOST=127.0.0.1
APP_PORT=3000
PUBLIC_PORT=443
PORTAL_DOMAIN=klamp.example.com
PORTAL_SCHEME=https
```

Portals become `https://<threadslug>-<port>.klamp.example.com`. PWA installation on Android
and iOS requires HTTPS (Chrome allows service workers on `localhost` without it). For quick
LAN experiments without a domain, `PORTAL_DOMAIN=192.168.1.50.nip.io` and
`BIND_HOST=0.0.0.0` works for plain HTTP, but PWA install will be unavailable on the phone.

## How lifecycle works

1. **Create.** A thread gets a slug, an SSH port, and a qcow2 overlay backed by
   `data/images/base.qcow2`. It boots with a cloud-init seed that creates the `agent` user
   and installs the app's SSH key. The manager waits for SSH and cloud-init.
2. **Use.** Every agent tool call, terminal keystroke, file operation, and portal request
   touches the thread.
3. **Suspend.** After the idle timeout (or when you click Suspend), QEMU saves the full VM
   state (`savevm`) into the thread overlay and quits. RAM/CPU are freed; disk usage grows by
   roughly the guest's memory footprint.
4. **Resume.** The next interaction starts QEMU with `-loadvm`, restoring running processes
   such as dev servers in ~2 seconds. Port forwards are recreated from the `portals` table.
5. **Shut down / reset.** A clean shutdown drops the memory snapshot, so only actual disk
   writes remain. Reset deletes the overlay and boots a fresh copy of the base. Delete
   removes the VM, messages, portals, and artifacts.

Copy-on-write chains look like:

```
debian-pristine.qcow2 (downloaded, read-only)
  └─ base.qcow2 (prepared: packages + 20GB virtual disk, shared by all threads)
       └─ <thread>/overlay.qcow2 (writes + optional suspended memory)
```

## Agent tools

The OpenRouter agent loop streams responses and can call:

| Tool | Purpose |
| --- | --- |
| `exec` | Run shell commands (primary tool) |
| `read_file`, `write_file`, `edit_file`, `list_dir` | File operations over SFTP |
| `publish_artifact` | Publish one final deliverable; HTML artifacts render interactively |
| `expose_port` | Register a portal for a listening guest port |
| `list_ports` | Discover listening guest ports |

Requests use streamed chat completions with tool calling and `usage: {include: true}` so
OpenRouter's actual cost (or a price-based estimate) is recorded. The agent is instructed to
verify work, be selective about artifacts, and expose running servers as portals.

## Artifacts

Artifacts are **durable, final user-facing deliverables**, not a log of intermediate renders
or QA checks. For plans, documentation, explainers, reports, dashboards, calculators, and
interactive demos, the agent is instructed to produce a single self-contained HTML file with
inline CSS/JS and publish that. HTML artifacts render in a sandboxed, interactive iframe in the
artifact viewer, and the raw endpoint applies a restrictive CSP and sandbox so artifact scripts
cannot access the app origin, cookies, storage, or API.

Republishing an artifact with the **same name** creates a new version; the gallery shows the
latest version, and older versions remain downloadable from the preview. A shared artifact
template and stylesheet are installed in each VM at `~/.klamp/artifact/template.html` and
`klamp-artifact.css` so generated HTML docs keep a consistent visual language.

Use **portals** for running applications that need a live server or backend; use **artifacts**
for durable output that should remain available when the VM is suspended. Screenshots and images
are still appropriate when the deliverable is inherently visual, but the agent should publish
the final version only.

## Secret manager

Open **Secrets** in the sidebar to add named credentials. The default local backend encrypts
values with AES-256-GCM before they touch SQLite; the list API omits them, and the UI reveals a
value only when you explicitly click Copy. Set `SECRETS_MASTER_KEY` to keep the local encryption
key out of `DATA_DIR` (a random key file is generated otherwise). Changing or losing the key
makes existing local values unreadable.

For production, the OpenBao backend stores values in a KV v2 mount and mints a read-only guest
token per VM. The list API still omits values, and the UI only reveals one on an explicit Copy.

Every VM is provisioned with `/usr/local/bin/klamp-secret`, which talks to a loopback broker on
the host through a QEMU `guestfwd` rule. No user-managed secret is baked into the base image,
seed ISO, or thread overlay, and a value changed in the UI is returned on the next lookup:

```bash
klamp-secret list                              # names + descriptions
klamp-secret get github_token --raw            # print a value (no trailing newline)
GITHUB_TOKEN="$(klamp-secret get github_token --raw)" git push
eval "$(klamp-secret env)" && npm publish      # export every secret for one command
```

A secret named `github_token` is automatically offered to git for `github.com` through the
`klamp-secret git-credential` helper; `gitlab_token` and `bitbucket_token` do the same for those
hosts. More generally, `git_<host_with_underscores>` works for any HTTPS git host.

### GitHub OAuth (optional)

Instead of pasting a PAT, connect GitHub from **Settings → GitHub**:

1. Create an OAuth App at `https://github.com/settings/applications/new`.
2. Enable **Device Flow** in the app settings. The callback URL is required by GitHub but
   unused by device flow.
3. Paste the client ID into Settings and click **Connect GitHub**.

Klamp uses GitHub's device flow (no client secret or callback), stores the resulting
`github_token` in the secret backend, and refreshes it before expiry. The internal refresh
token is hidden from guests and the Secrets UI. The existing HTTPS git helper picks up
`github_token` automatically.

Scopes default to `repo workflow`, so GitHub Actions workflow files can be pushed. Set
`GITHUB_OAUTH_SCOPES` if you need something different. Changing scopes requires reconnecting
GitHub, since scopes are fixed when the token is issued. Disconnect removes the local tokens;
revoke the OAuth App on GitHub if you want to invalidate them there too.

This is a user OAuth token, so it can reach any repository the GitHub user can access. For
least privilege, use fine-grained PATs or a GitHub App installation token instead.

The agent is told to use values inline and never print them. As a safety net, tool output that
contains a known secret value is redacted before it is sent to the model or persisted in the
chat transcript.

Secret access is traced end-to-end: UI routes, the guest broker, and token
issue/revoke events emit structured JSON logs with a `traceId`, and a bounded
`secret_audit` table backs the **Recent secret access** section on the Secrets page. No
values, tokens, or accessors are logged. Set `LOG_LEVEL=debug` to include per-request
OpenBao HTTP tracing. See [`docs/openbao/README.md`](docs/openbao/README.md#12-logging-and-tracing).

Caveats: this is single-user software, so every VM can read every secret. A compromised
sandbox can exfiltrate a secret through the allowed HTTP(S) proxy. Keep the data directory (and
`SECRETS_MASTER_KEY`, if used) private, and rotate anything that may have been exposed.

### OpenBao backend

OpenBao is the intended production backend. On the production host it is already installed, initialized,
unsealed, and provisioned:

- KV v2 mount `klamp`
- policies `klamp-app` and `klamp-guest`
- token role `klamp-guest`
- an Klamp app token in sops at `openbao/app_token`
- auto-unseal from sops-managed unseal keys

**Do not reinitialize OpenBao.** The initial root token has been revoked. Do not run
`bao operator init` or the bootstrap helper against the production host; use the recovery procedure in
`~/nix-config/README.md` if a root token is ever required.

The OpenBao backend is implemented and selected with:

```dotenv
SECRETS_BACKEND=openbao
OPENBAO_ADDR=http://127.0.0.1:8200
OPENBAO_TOKEN_FILE=/run/secrets/openbao/app_token
```

The app stores values and descriptions in KV v2, mints a read-only guest token per VM, and the
loopback broker validates and forwards that token so OpenBao handles policy and audit. Settings
shows the selected backend and whether it is ready. The local SQLite backend remains the
default zero-ops fallback.

[`docs/openbao/README.md`](docs/openbao/README.md) is the canonical operational README:
current state, app-token handling, KV conventions, policies, guest token lifecycle,
verification, rotation, security rules, and troubleshooting. The raw host handoff is in
[`docs/openbao-klamp-handoff.md`](docs/openbao-klamp-handoff.md).

### Migrating an existing Ampclone install

The rebrand is mostly automatic, but OpenBao state needs a root/sudo token once:

```bash
export BAO_ADDR=http://127.0.0.1:8200
export BAO_TOKEN=<root-or-sudo-token>
./tools/migrate-ampclone-to-klamp.sh
```

That copies every KV value/description from `ampclone/` to `klamp/`, creates the
`klamp-app` / `klamp-guest` policies and guest role, and prints a new app token to
store in sops. Set `APPLY_ENV=1` to rewrite the three `OPENBAO_*` names in `.env`.

Other live state is adopted automatically:

- `data/ampclone.db` is renamed to `data/klamp.db` on first start.
- Suspended VMs saved under the old `ampstate` QEMU snapshot still resume; new
  snapshots use `klampstate`.
- `/usr/local/bin/amp-secret` remains as a symlink to `klamp-secret` for scripts
  written before the rename.

## Development

```bash
pnpm typecheck
pnpm build
node tools/gen-icons.mjs      # regenerate PWA icons
```

The server uses `node:sqlite` (built into Node 24), so there is no native database build.

## Testing

KVM integration is covered by a real-QEMU acceptance suite, not just mocks. See
[`tests/README.md`](tests/README.md) for the full matrix. Summary:

```bash
pnpm test          # fast unit tests (no KVM required)
pnpm test:kvm      # real QEMU/KVM acceptance, ~2min with a prepared base
pnpm test:all      # both
pnpm test:kvm:full # forces a from-scratch base image build (~4 min)
```

The KVM suite boots actual VMs and verifies:

- KVM acceleration, 20GB disk expansion, cloud-init completion, Node/toolchain
- `restrict=on`, guestfwd proxy, host access blocked, public egress allowed, private
  targets denied, concurrent proxied requests, and no host API leak
- terminal WebSocket, SFTP/file API, HTTP + WebSocket portals
- a full agent tool loop (exec + artifact publishing) against a mock OpenRouter
- host-managed secrets (local and, with `KVM_TEST_OPENBAO=1`, real OpenBao guest tokens)
- CoW overlays, shared base integrity, and unique ports across threads
- suspend/resume preserving running processes, files, portals, and boot ID; portal-triggered
  wake from suspension
- server-crash adoption of a still-running QEMU process, including egress after adoption
- idle auto-suspend, cold shutdown snapshot cleanup, cold boot, reset, delete, and orphan
  process cleanup

The suite is isolated: it takes a temporary `DATA_DIR`, random app/SSH/proxy ports, a
separate mock OpenRouter, and removes everything afterward. It reuses the prepared base as
a read-only backing file by default; `KVM_TEST_BUILD_BASE=1` (or `pnpm test:kvm:full`)
exercises the full download/provision path instead.

### Testing the agent without spending money

`tools/mock-openrouter.mjs` is a deterministic OpenRouter-compatible endpoint that streams
tool calls. In one terminal:

```bash
node tools/mock-openrouter.mjs 4010
```

In another:

```bash
OPENROUTER_API_KEY=test \
OPENROUTER_BASE_URL=http://127.0.0.1:4010/api/v1 \
pnpm start
```

Set a thread's model to `mock/model` (composer), send a message, and you should see an
`exec` tool call and a published artifact. The mock logs each request it serves.

## Data and backups

Everything lives under `DATA_DIR`:

```
data/
  klamp.db              # SQLite (WAL; local backend secret values are encrypted)
  ssh/id_ed25519           # guest SSH key
  secrets/master.key       # local backend encryption key (unless env key is set)
  images/
    debian-pristine.qcow2  # downloaded cloud image
    base.qcow2             # prepared shared base
    base.ready
  vms/<thread>/
    overlay.qcow2          # disk + saved memory
    seed.iso
    qemu.log
  artifacts/<thread>/      # artifact files
```

Back up the whole directory while the app is stopped (or at least suspend VMs first). The
SSH key, SQLite DB, and `secrets/master.key` are sensitive; if you use `SECRETS_MASTER_KEY`,
back it up separately or the stored secret values cannot be decrypted. With
`SECRETS_BACKEND=openbao`, secret values live in OpenBao's Raft storage instead; back that up
and keep the unseal keys separate (see [`docs/openbao/README.md`](docs/openbao/README.md)).

## Security notes

- **There is no authentication.** Bind to loopback by default and put an authenticating
  reverse proxy in front if you expose it beyond your machine. Do not publish it to the
  internet as-is.
- The agent has passwordless sudo **inside** the VM, not on the host. VM escape prevention
  relies on KVM/QEMU isolation; keep QEMU and the host kernel patched.
- Thread VMs are started with QEMU `restrict=on`. They cannot reach `10.0.2.2`, host
  loopback, or the internet directly. The only egress path is `guestfwd` to the app's
  HTTP(S) proxy, which rejects private/loopback/link-local/metadata addresses after DNS
  resolution and connects to the validated IP (DNS-rebinding resistant). Keep
  `GUEST_PROXY_ENABLED=1` unless you deliberately want to remove that boundary.
- Portals proxy arbitrary guest HTTP/WS traffic under the portal domain. Treat portal hosts
  as untrusted apps; they share the portal domain's cookie scope, so use a dedicated
  domain for the app if you care about cookie isolation.
- The SSH key is stored in `data/ssh`; protect the data directory.
- Secret values are encrypted at rest, but every running sandbox can request every secret
  through the host broker. Treat a sandbox as trusted with your stored credentials (it already
  has a shell and network egress), and keep the data directory and `SECRETS_MASTER_KEY` private.

## Limitations / roadmap

- Single user, no auth, no teams, no audit log.
- No built-in VNC/remote-desktop view. Terminal, files, artifacts, and portals are included;
  adding noVNC on top of QEMU's VNC display is a natural next step.
- Portals are host-based; a wildcard DNS name is required for access from other devices.
- One host only. There is no scheduler or multi-node placement.
- Sandbox egress is HTTP(S)-proxy based by design. Raw TCP/SSH/database egress is blocked
  unless you explicitly change `GUEST_PROXY_ALLOWED_PORTS`/the proxy policy. Use HTTPS
  git/npm/apt/curl, which are configured automatically.
- The prepared base image is Debian 12 x86-64 and is not rebuilt automatically when
  `BASE_IMAGE_URL` changes; delete `data/images/base.qcow2` and `base.ready` to re-prepare
  (after deleting old threads, which depend on it).
