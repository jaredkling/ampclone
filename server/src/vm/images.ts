import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { config, paths } from '../config.js';
import { ensureDir, fileExists } from '../util.js';

const execFileAsync = promisify(execFile);

export const PRISTINE_IMAGE = path.join(paths.images, 'debian-pristine.qcow2');
export const BASE_READY_MARKER = path.join(paths.images, 'base.ready');

export async function ensureDirs(): Promise<void> {
  await Promise.all([
    ensureDir(paths.images),
    ensureDir(paths.sshKey.replace(/\/[^/]+$/, '')),
    ensureDir(paths.vms),
    ensureDir(paths.artifacts),
  ]);
}

export async function ensureSshKey(): Promise<string> {
  const keyPath = paths.sshKey;
  if (!(await fileExists(keyPath))) {
    await ensureDir(path.dirname(keyPath));
    await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-C', 'ampclone', '-f', keyPath]);
    await fsp.chmod(keyPath, 0o600);
  }
  return fsp.readFile(paths.sshPubKey, 'utf8');
}

export async function commandExists(cmd: string, versionFlag = '--version'): Promise<boolean> {
  try {
    await execFileAsync(cmd, [versionFlag], { timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export async function ensurePristineImage(
  onProgress?: (received: number, total: number) => void,
): Promise<void> {
  if (await fileExists(PRISTINE_IMAGE)) return;
  await ensureDir(paths.images);
  const tmp = `${PRISTINE_IMAGE}.part`;
  console.log(`[image] downloading base image from ${config.baseImageUrl}`);
  const res = await fetch(config.baseImageUrl, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Failed to download base image: HTTP ${res.status} ${res.statusText}`);
  }
  const total = Number(res.headers.get('content-length') ?? 0);
  let received = 0;
  let lastReport = 0;
  const source = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream);
  source.on('data', (chunk: Buffer) => {
    received += chunk.length;
    if (received - lastReport > 25 * 1024 * 1024) {
      lastReport = received;
      onProgress?.(received, total);
      console.log(
        `[image] ${(received / 1e6).toFixed(0)}MB${total ? ` / ${(total / 1e6).toFixed(0)}MB` : ''}`,
      );
    }
  });
  try {
    await pipeline(source, fs.createWriteStream(tmp));
    await fsp.rename(tmp, PRISTINE_IMAGE);
    console.log('[image] base image ready');
  } catch (err) {
    await fsp.rm(tmp, { force: true });
    throw err;
  }
}

export async function createOverlay(target: string, backing: string): Promise<void> {
  await fsp.rm(target, { force: true });
  // qemu-img resolves a relative -b against the overlay's own directory and
  // stores it verbatim. Keeping the reference relative makes the data
  // directory portable across mount points: a base prepared on the host at
  // ./data embeds "debian-pristine.qcow2" instead of an absolute host path
  // that does not exist when the same directory is mounted at /data in Docker.
  const backingRef = path.relative(path.dirname(target), backing);
  await execFileAsync(config.qemuImgBin, [
    'create',
    '-q',
    '-f',
    'qcow2',
    '-b',
    backingRef,
    '-F',
    'qcow2',
    target,
  ]);
}

export interface QemuImgInfo {
  virtualSize: number;
  actualSize: number;
}

export async function qemuImgInfo(file: string): Promise<QemuImgInfo | null> {
  try {
    const { stdout } = await execFileAsync(
      config.qemuImgBin,
      ['info', '-U', '--output=json', file],
      { timeout: 15_000 },
    );
    const parsed = JSON.parse(stdout) as {
      'virtual-size'?: number;
      'actual-size'?: number;
    };
    return {
      virtualSize: Number(parsed['virtual-size'] ?? 0),
      actualSize: Number(parsed['actual-size'] ?? 0),
    };
  } catch {
    return null;
  }
}

/** Parse `qemu-img snapshot -l` output (IT DOES NOT SUPPORT JSON). */
export function parseSnapshotList(output: string): string[] {
  const names: string[] = [];
  for (const line of output.split('\n')) {
    const match = line.match(/^\s*\d+\s+(\S+)\s+/);
    if (match?.[1] && match[1] !== 'TAG') names.push(match[1]);
  }
  return names;
}

export async function listSnapshots(file: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      config.qemuImgBin,
      ['snapshot', '-l', '-U', file],
      { timeout: 15_000 },
    );
    return parseSnapshotList(stdout);
  } catch {
    return [];
  }
}

export async function createSeedIso(
  dir: string,
  hostname: string,
  sshPubKey: string,
  opts: { installPackages?: boolean; extraUserData?: string; proxyUrl?: string } = {},
): Promise<string> {
  const seedPath = path.join(dir, 'seed.iso');
  const packageBlock = opts.installPackages
    ? `package_update: true
package_upgrade: false
packages:
  - git
  - curl
  - jq
  - ca-certificates
  - unzip
  - zip
  - python3
  - python3-pip
  - python3-venv
  - ripgrep
  - build-essential
  - tmux
  - htop
  - vim
  - nano
  - sqlite3
  - net-tools
  - lsof
  - chromium
  - imagemagick
`
    : `package_update: false
`;
  const proxyBlock = opts.proxyUrl
    ? `write_files:
  - path: /etc/profile.d/amp-proxy.sh
    permissions: '0644'
    content: |
      export http_proxy="${opts.proxyUrl}"
      export https_proxy="${opts.proxyUrl}"
      export HTTP_PROXY="${opts.proxyUrl}"
      export HTTPS_PROXY="${opts.proxyUrl}"
      export no_proxy="localhost,127.0.0.1,::1,.local"
      export NO_PROXY="localhost,127.0.0.1,::1,.local"
      export NODE_USE_ENV_PROXY=1
  - path: /etc/environment
    append: true
    permissions: '0644'
    content: |
      http_proxy=${opts.proxyUrl}
      https_proxy=${opts.proxyUrl}
      HTTP_PROXY=${opts.proxyUrl}
      HTTPS_PROXY=${opts.proxyUrl}
      no_proxy=localhost,127.0.0.1,::1,.local
      NO_PROXY=localhost,127.0.0.1,::1,.local
      NODE_USE_ENV_PROXY=1
  - path: /etc/apt/apt.conf.d/95amp-proxy
    permissions: '0644'
    content: |
      Acquire::http::Proxy "${opts.proxyUrl}";
      Acquire::https::Proxy "${opts.proxyUrl}";
  - path: /etc/gitconfig
    permissions: '0644'
    content: |
      [http]
          proxy = ${opts.proxyUrl}
          noProxy = localhost,127.0.0.1,::1,.local
  - path: /etc/pip.conf
    permissions: '0644'
    content: |
      [global]
      proxy = ${opts.proxyUrl}
  - path: /home/${config.vm.sshUser}/.npmrc
    owner: ${config.vm.sshUser}:${config.vm.sshUser}
    permissions: '0644'
    content: |
      proxy=${opts.proxyUrl}
      https-proxy=${opts.proxyUrl}
      noproxy=localhost,127.0.0.1,::1,.local
`
    : '';
  const userData = `#cloud-config
hostname: ${hostname}
manage_etc_hosts: true
preserve_hostname: false
ssh_pwauth: false
disable_root: true
users:
  - default
  - name: ${config.vm.sshUser}
    gecos: Agent
    groups: [sudo]
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: true
    ssh_authorized_keys:
      - ${sshPubKey.trim()}
${proxyBlock}${packageBlock}runcmd:
  - [ bash, -lc, "mkdir -p /home/${config.vm.sshUser}/workspace && chown -R ${config.vm.sshUser}:${config.vm.sshUser} /home/${config.vm.sshUser}" ]
${
  opts.installPackages
    ? `  - [ bash, -lc, "curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs" ]
`
    : ''
}${opts.extraUserData ?? ''}`;
  const metaData = `instance-id: amp-${hostname}
local-hostname: ${hostname}
`;
  const tmpDir = path.join(dir, 'seed');
  await ensureDir(tmpDir);
  await fsp.writeFile(path.join(tmpDir, 'user-data'), userData);
  await fsp.writeFile(path.join(tmpDir, 'meta-data'), metaData);
  await execFileAsync(
    config.mkisofsBin,
    ['-quiet', '-output', seedPath, '-volid', 'cidata', '-joliet', '-rock', 'user-data', 'meta-data'],
    { cwd: tmpDir, timeout: 30_000 },
  );
  return seedPath;
}

export function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return !isPidAlive(pid);
}

export function spawnQemu(args: string[], logPath: string): { pid: number; child: import('node:child_process').ChildProcess } {
  const log = fs.openSync(logPath, 'a');
  const child = spawn(config.qemuBin, args, {
    detached: true,
    stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  if (!child.pid) throw new Error('Failed to start qemu');
  child.unref();
  return { pid: child.pid, child };
}

export interface GuestForward {
  host: string;
  guestPort: number;
  cmd: string;
}

export function baseArgs(opts: {
  name: string;
  uuid?: string;
  vcpu: number;
  ramMb: number;
  disk: string;
  seed: string;
  qmpPath: string;
  hostForwards: { hostPort: number; guestPort: number }[];
  loadSnapshot?: string;
  /** Block slirp host gateway and direct egress; expose only guestfwd proxy. */
  restricted?: boolean;
  guestProxyCmd?: string;
  /** Additional guestfwd endpoints (e.g. the secrets broker). */
  guestForwards?: GuestForward[];
}): string[] {
  const args = [
    '-name',
    `ampclone-${opts.name}`,
    '-machine',
    'q35,accel=kvm',
    '-cpu',
    'host',
    '-smp',
    String(opts.vcpu),
    '-m',
    String(opts.ramMb),
    '-drive',
    `file=${opts.disk},if=virtio,cache=writeback,discard=unmap`,
    '-drive',
    `file=${opts.seed},format=raw,if=virtio,readonly=on`,
    '-netdev',
    [
      'user,id=net0',
      ...(opts.restricted ? ['restrict=on'] : []),
      ...opts.hostForwards.map((f) => `hostfwd=tcp:127.0.0.1:${f.hostPort}-:${f.guestPort}`),
      ...(opts.restricted && opts.guestProxyCmd
        ? [
            `guestfwd=tcp:${config.guestProxy.guestHost}:${config.guestProxy.guestPort}-cmd:${opts.guestProxyCmd}`,
          ]
        : []),
      ...(opts.guestForwards ?? []).map(
        (forward) =>
          `guestfwd=tcp:${forward.host}:${forward.guestPort}-cmd:${forward.cmd}`,
      ),
    ].join(','),
    '-device',
    'virtio-net-pci,netdev=net0',
    '-object',
    'rng-random,filename=/dev/urandom,id=rng0',
    '-device',
    'virtio-rng-pci,rng=rng0',
    '-device',
    'virtio-balloon-pci',
    '-display',
    'none',
    '-qmp',
    `unix:${opts.qmpPath},server=on,wait=off`,
    '-pidfile',
    path.join(path.dirname(opts.qmpPath), 'qemu.pid'),
  ];
  if (opts.uuid) args.push('-uuid', opts.uuid);
  if (opts.loadSnapshot) args.push('-loadvm', opts.loadSnapshot);
  return args;
}
