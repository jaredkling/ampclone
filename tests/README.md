# Tests

KVM is the critical subsystem, so it has both fast unit coverage and a real-QEMU
acceptance suite. Nothing here mocks QEMU.

## Commands

```bash
pnpm test            # unit tests, no KVM needed (~5s)
pnpm test:kvm        # real KVM acceptance (~2min with a prepared base)
pnpm test:kvm:full   # force base-image download + provisioning (~4min)
pnpm test:all        # unit + KVM
```

`pnpm test:kvm` requires:

- Linux with `/dev/kvm` readable/writable
- `qemu-system-x86_64`, `qemu-img`, `mkisofs` or `genisoimage`
- an SSH client (`ssh`)
- a prepared base in `data/images/base.qcow2` (or pristine image to build from;
  `KVM_TEST_BUILD_BASE=1` forces a build). If no base/pristine exists, the suite starts
  from the `BASE_IMAGE_URL` download.

The suite uses a temporary `DATA_DIR`, random app/SSH/proxy ports, and a separate mock
OpenRouter. It removes the temp directory and asserts no orphan QEMU processes remain.

## Unit suite (`tests/unit`)

| File | Coverage |
| --- | --- |
| `base-args.test.ts` | Exact QEMU flags: `accel=kvm`, CPU/RAM, UUID, virtio disk options, read-only seed, host forwards, `restrict=on`, `guestfwd -cmd:` bridge, `-loadvm`; builder has no restriction. |
| `guest-proxy.test.ts` | IPv4/IPv6 public-address classification (loopback, RFC1918, CGNAT, link-local, metadata, documentation, mapped IPv6, transition ranges), SSRF blocking after DNS, allowlist behavior, HTTP forwarding, CONNECT tunneling, disallowed ports, non-proxy requests. |
| `secret-core.test.ts` | Secret name validation, AES-256-GCM round-trip and tamper/wrong-key failure, per-thread broker token derivation/verification, and longest-first output redaction. |
| `openbao.test.ts` | OpenBao KV v2 store against a fake OpenBao HTTP server: CRUD/rename, custom metadata, guest token mint/lookup/renew/revoke, read-only guest policy, use tracking, and redaction cache. |
| `secret-audit.test.ts` | Durable secret-access audit rows: trace id/actor/thread propagation, ok/denied/error outcomes, status/duration capture, no value fields, and retention pruning. |
| `github.test.ts` | GitHub OAuth device flow against a fake GitHub: device start/poll, token + refresh-token storage, login/status, refresh, disconnect, and audit events. |
| `artifacts.test.ts` | Artifact identity by name, version increments, immutable version files/URLs, version listing, and cascade deletion. |
| `qmp.test.ts` | QMP greeting/negotiation, command responses, HMP savevm, errors, timeouts, socket-close rejection. |
| `snapshot-list.test.ts` | `qemu-img snapshot -l` human-output parser (QEMU does not emit JSON here). |

Conversation/token trimming, portal host parsing, and provider streaming are exercised by
manual/UI tests; they are not part of the KVM suite's critical path.

## KVM acceptance (`tests/kvm`)

`kvm-acceptance.test.mjs` boots real VMs and runs this scenario serially:

1. **Boot** — create a thread, wait for SSH/cloud-init, assert QEMU uses
   `q35,accel=kvm`, `-cpu host`, 2 vCPU/2GB, a 20GB expanded root filesystem, Node 24,
   Chromium, and the prepared base. Verify the overlay's backing file.
2. **Secrets** — add a secret through the API, assert the value is absent from list
   responses and the SQLite file, fetch it live with `klamp-secret get`, update it and fetch
   again without rebooting, exercise the git credential helper, confirm unauthenticated
   broker requests are rejected, and verify structured audit events for UI and broker access
   without value leakage. Set `KVM_TEST_OPENBAO=1` to run this against real OpenBao so the
   guest token mint/validate/revoke path is exercised end-to-end.
4. **Network boundary** — assert the guest cannot reach `10.0.2.2` (host app/canary),
   cannot reach the internet directly, can reach an allowlisted host through the
   `guestfwd` proxy, and gets `403` for private proxy targets. Verify proxy environment,
   apt/git/npm configuration, and **five concurrent** proxied requests (catches QEMU's
   single-persistent-chardev trap). Set `KVM_TEST_INTERNET=1` to additionally require real
   HTTPS + Node `fetch` egress through the proxy.
5. **Terminal/files/portals** — WebSocket terminal command, SFTP file write/read/upload/
   delete, HTTP portal, and a WebSocket portal against a guest echo server.
6. **Agent** — run the mock OpenRouter tool loop, execute `exec` inside the VM, publish an
   artifact, verify downloaded artifact bytes, and usage cost.
7. **CoW** — boot a second VM, assert small overlay, correct backing chain, distinct ports,
   file isolation, and that the shared base file is unmodified.
8. **Suspend/resume** — save VM state, assert QEMU exited before the API reports
   `suspended`, snapshot exists, RAM-sized overlay growth; wake by hitting a portal (503
   wake page), assert same guest boot ID, background process alive, marker file intact,
   portal serving, and `-loadvm klampstate` on the new QEMU process.
9. **Crash adoption** — `SIGKILL` the app, assert QEMU survives, restart, assert the same
   QEMU PID is adopted, SSH/portal/proxy still work (this covers the fixed proxy port and
   per-connection bridge script), then suspend cleanly.
10. **Idle** — set idle timeout to 2s, write a marker, wait for the monitor to suspend,
    assert QEMU exited, restore the setting.
11. **Cold lifecycle** — shutdown drops the memory snapshot and preserves disk writes;
    cold boot has a new boot ID and no `-loadvm`; reset empties the workspace and restores
    the 20GB root; delete stops QEMU, removes the VM dir, and returns 404.
12. **Cleanup** — no QEMU processes remain, temp data is removed, and the source base image
    mtime is unchanged.

## Environment knobs

| Variable | Effect |
| --- | --- |
| `KVM_TEST_BUILD_BASE=1` | Ignore the prepared base and exercise full pristine→base provisioning |
| `KVM_TEST_INTERNET=1` | Add real public HTTPS + Node `fetch` through the proxy (network required) |
| `KVM_TEST_OPENBAO=1` | Run the secrets scenario against the real OpenBao at `OPENBAO_ADDR` using `OPENBAO_TOKEN`/`OPENBAO_TOKEN_FILE`; test secrets use unique names and are deleted |
| `KVM_TEST_BASE_DIR=/path` | Use another prepared `base.qcow2`/`base.ready` as the seed chain |
| `KVM_TEST_DATA_ROOT=/path` | Put per-run temp data somewhere other than the OS temp dir |

## What is not covered

- Host kernel/QEMU privilege-escalation vulnerabilities (keep them patched)
- HTTPS/wildcard-DNS portal deployment and a real phone PWA install
- Multi-host scheduling, VM migration, and network-partition fault injection
- Browser UI end-to-end tests (the UI was checked manually with Chromium; the KVM suite
  covers the APIs and WebSocket protocols underneath it)
- Real OpenRouter provider variability (the agent protocol is tested against a deterministic
  mock; add `KVM_TEST_INTERNET=1` for real proxy egress)

The Docker image was separately smoke-tested with QEMU 7.2 (the bookworm package): KVM boot,
`restrict=on` networking, proxy egress (curl + concurrent requests + Node fetch), suspend,
and resume all passed. The acceptance suite's default target is the host's QEMU 11.
