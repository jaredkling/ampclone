import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
// Native loader: variables already set in the process environment win, which
// matches dotenv's default behavior. Check both the repo root and cwd so the
// native and container runs resolve .env the same way.
for (const envFile of new Set([path.join(root, '.env'), path.join(process.cwd(), '.env')])) {
  if (!fs.existsSync(envFile)) continue;
  try {
    process.loadEnvFile(envFile);
  } catch (err) {
    console.warn(
      `[config] could not load ${envFile}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

const tlsCert = process.env.TLS_CERT ? path.resolve(root, process.env.TLS_CERT) : undefined;
const tlsKey = process.env.TLS_KEY ? path.resolve(root, process.env.TLS_KEY) : undefined;
const tls =
  tlsCert && tlsKey && fs.existsSync(tlsCert) && fs.existsSync(tlsKey)
    ? { cert: fs.readFileSync(tlsCert), key: fs.readFileSync(tlsKey) }
    : undefined;
const portalScheme =
  process.env.PORTAL_SCHEME ?? (tls ? 'https' : process.env.PUBLIC_SCHEME ?? 'http');
const appPort = num('APP_PORT', 3000);
const openBaoAddr = (process.env.OPENBAO_ADDR ?? '').trim();
const requestedSecretsBackend = (process.env.SECRETS_BACKEND ?? '').trim().toLowerCase();
const secretsBackend: 'local' | 'openbao' =
  requestedSecretsBackend === 'openbao' || (!requestedSecretsBackend && openBaoAddr)
    ? 'openbao'
    : 'local';

export const config = {
  root,
  dataDir: process.env.DATA_DIR
    ? path.resolve(root, process.env.DATA_DIR)
    : path.join(root, 'data'),
  webDist: path.resolve(root, 'web/dist'),
  host: process.env.BIND_HOST ?? '127.0.0.1',
  port: appPort,
  publicPort: num('PUBLIC_PORT', appPort),
  portalDomain: process.env.PORTAL_DOMAIN ?? 'localhost',
  portalScheme,
  tls,
  chatGPTPlanEnabled: process.env.CHATGPT_PLAN_ENABLED === '1',
  openRouterKeyEnv: process.env.OPENROUTER_API_KEY ?? '',
  openRouterBaseUrl: (process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1').replace(/\/$/, ''),
  baseImageUrl:
    process.env.BASE_IMAGE_URL ??
    'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-genericcloud-amd64.qcow2',
  qemuBin: process.env.QEMU_BIN ?? 'qemu-system-x86_64',
  qemuImgBin: process.env.QEMU_IMG_BIN ?? 'qemu-img',
  mkisofsBin: process.env.MKISOFS_BIN ?? 'mkisofs',
  sshPortStart: num('SSH_PORT_START', 22100),
  hostPortStart: num('HOST_PORT_START', 23100),
  defaultModel: process.env.DEFAULT_MODEL ?? 'anthropic/claude-sonnet-4.5',
  vm: {
    vcpu: num('VM_VCPU', 4),
    ramMb: num('VM_RAM_MB', 4096),
    diskGb: num('VM_DISK_GB', 20),
    idleSuspendSeconds: num('VM_IDLE_SUSPEND_SECONDS', 600),
    monitorIntervalMs: num('VM_MONITOR_INTERVAL_MS', 15_000),
    sshUser: process.env.VM_SSH_USER ?? 'agent',
  },
  maxToolOutputChars: num('MAX_TOOL_OUTPUT_CHARS', 20_000),
  guestProxy: {
    enabled: process.env.GUEST_PROXY_ENABLED !== '0',
    // Fixed so VMs adopted after a server crash keep a working proxy target.
    port: num('GUEST_PROXY_PORT', 3129),
    allowPrivate: process.env.GUEST_PROXY_ALLOW_PRIVATE === '1',
    allowHosts: (process.env.GUEST_PROXY_ALLOW_HOSTS ?? '')
      .split(',')
      .map((host) => host.trim())
      .filter(Boolean),
    allowedPorts: (process.env.GUEST_PROXY_ALLOWED_PORTS ?? '80,443')
      .split(',')
      .map((port) => Number(port.trim()))
      .filter((port) => Number.isInteger(port) && port > 0 && port < 65536),
    /** Guest-side endpoint exposed by QEMU's guestfwd. */
    guestHost: '10.0.2.100',
    guestPort: 3128,
  },
  secrets: {
    enabled: process.env.SECRETS_ENABLED !== '0',
    backend: secretsBackend,
    // Fixed so adopted VMs keep working after an app restart.
    port: num('SECRETS_PORT', 3130),
    /** Guest-side endpoint exposed by QEMU's guestfwd. */
    guestHost: '10.0.2.100',
    guestPort: num('SECRETS_GUEST_PORT', 3127),
    /** Optional passphrase for encrypting values at rest (otherwise a local key file is used). */
    masterKeyEnv: process.env.SECRETS_MASTER_KEY ?? '',
    openBao: {
      addr: (openBaoAddr || 'http://127.0.0.1:8200').replace(/\/$/, ''),
      token: process.env.OPENBAO_TOKEN ?? '',
      tokenFile: process.env.OPENBAO_TOKEN_FILE ?? '',
      mount: process.env.OPENBAO_KV_MOUNT ?? 'klamp',
      guestPolicy: process.env.OPENBAO_GUEST_POLICY ?? 'klamp-guest',
      guestRole: process.env.OPENBAO_GUEST_ROLE ?? 'klamp-guest',
      namespace: process.env.OPENBAO_NAMESPACE ?? '',
      appTokenRenewSeconds: num('OPENBAO_APP_TOKEN_RENEW_SECONDS', 6 * 3600),
    },
  },
  github: {
    clientIdEnv: process.env.GITHUB_OAUTH_CLIENT_ID ?? '',
    scopes: (process.env.GITHUB_OAUTH_SCOPES ?? 'repo workflow').trim(),
    baseUrl: (process.env.GITHUB_OAUTH_BASE_URL ?? 'https://github.com').replace(/\/$/, ''),
    apiUrl: (process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com').replace(/\/$/, ''),
    refreshIntervalMs: num('GITHUB_OAUTH_REFRESH_INTERVAL_MS', 5 * 60_000),
    refreshSkewSeconds: num('GITHUB_OAUTH_REFRESH_SKEW_SECONDS', 300),
  },
} as const;

export const guestProxyUrl = `http://${config.guestProxy.guestHost}:${config.guestProxy.guestPort}`;

export const paths = {
  get webDist() {
    return config.webDist;
  },
  get images() {
    return path.join(config.dataDir, 'images');
  },
  get baseImage() {
    return path.join(paths.images, 'base.qcow2');
  },
  get sshKey() {
    return path.join(config.dataDir, 'ssh', 'id_ed25519');
  },
  get sshPubKey() {
    return `${paths.sshKey}.pub`;
  },
  get vms() {
    return path.join(config.dataDir, 'vms');
  },
  get artifacts() {
    return path.join(config.dataDir, 'artifacts');
  },
  get secrets() {
    return path.join(config.dataDir, 'secrets');
  },
  get secretMasterKey() {
    return path.join(paths.secrets, 'master.key');
  },
  get db() {
    return path.join(config.dataDir, 'klamp.db');
  },
  vm(threadId: string) {
    return path.join(paths.vms, threadId);
  },
  artifactDir(threadId: string) {
    return path.join(paths.artifacts, threadId);
  },
};
