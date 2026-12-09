import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const root = path.resolve(import.meta.dirname, '../..');

export function exists(p) {
  return fsSync.existsSync(p);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function run(command, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 10 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += chunk.toString('utf8');
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeout ?? 120_000);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, signal: null, stdout, stderr: `${stderr}${err.message}`, timedOut });
    });
  });
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function qemuPidsForDataDir(dataDir) {
  const result = [];
  let entries;
  try {
    entries = fsSync.readdirSync('/proc');
  } catch {
    return result;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = fsSync.readFileSync(`/proc/${entry}/cmdline`, 'utf8');
      if (cmdline.includes('qemu-system') && cmdline.includes(dataDir)) {
        result.push(Number(entry));
      }
    } catch {
      /* process disappeared */
    }
  }
  return result;
}

async function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, '127.0.0.1');
  });
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function freePortNear(start) {
  for (let port = start; port < start + 200; port++) {
    if (await portFree(port)) return port;
  }
  throw new Error(`No free port near ${start}`);
}

export async function preflight() {
  const errors = [];
  try {
    await fs.access('/dev/kvm', fsSync.constants.R_OK | fsSync.constants.W_OK);
  } catch {
    errors.push('/dev/kvm is missing or not readable/writable');
  }
  const qemu = await run('qemu-system-x86_64', ['--version'], { timeout: 10_000 });
  if (qemu.code !== 0) errors.push('qemu-system-x86_64 is not available');
  const qemuImg = await run('qemu-img', ['--version'], { timeout: 10_000 });
  if (qemuImg.code !== 0) errors.push('qemu-img is not available');
  const mkisofs = await run('mkisofs', ['-version'], { timeout: 10_000 });
  const genisoimage = await run('genisoimage', ['--version'], { timeout: 10_000 });
  if (mkisofs.code !== 0 && genisoimage.code !== 0) {
    errors.push('mkisofs/genisoimage is not available');
  }
  if (errors.length > 0) {
    throw new Error(`KVM test preflight failed:\n${errors.map((e) => ` - ${e}`).join('\n')}`);
  }
  return {
    qemu: qemu.stdout.split('\n')[0],
    qemuImg: qemuImg.stdout.split('\n')[0],
  };
}

async function startCanary() {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/canary' ? 200 : 404, { 'content-type': 'text/plain' });
    res.end(req.url === '/canary' ? 'canary-ok' : 'not-found');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { server, port: server.address().port };
}

async function startMockOpenRouter() {
  const port = await freePort();
  const logFile = path.join(os.tmpdir(), `ampclone-mock-${process.pid}-${port}.log`);
  const out = fsSync.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(root, 'tools/mock-openrouter.mjs'), String(port)], {
    cwd: root,
    stdio: ['ignore', out, out],
  });
  for (let i = 0; i < 50; i++) {
    if (pidAlive(child.pid)) {
      try {
        await new Promise((resolve, reject) => {
          const socket = net.connect(port, '127.0.0.1');
          socket.once('connect', () => {
            socket.destroy();
            resolve();
          });
          socket.once('error', reject);
        });
        return {
          child,
          port,
          url: `http://127.0.0.1:${port}/api/v1`,
          stop: () => new Promise((resolve) => {
            child.once('exit', resolve);
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 2000).unref();
          }),
          logFile,
        };
      } catch {
        /* retry */
      }
    }
    await sleep(100);
  }
  child.kill('SIGKILL');
  throw new Error(`Mock OpenRouter failed to start; log: ${logFile}`);
}

export async function makeEnvironment({ buildBase = false } = {}) {
  const dataRoot =
    process.env.KVM_TEST_DATA_ROOT ?? path.join(os.tmpdir(), 'ampclone-kvm-tests');
  await fs.mkdir(dataRoot, { recursive: true });
  const dataDir = await fs.mkdtemp(path.join(dataRoot, 'run-'));
  const appPort = await freePort();
  const proxyPort = await freePort();
  const secretsPort = await freePort();
  const openBaoMode = process.env.KVM_TEST_OPENBAO === '1';
  let openBaoTokenFile = null;
  if (openBaoMode) {
    const inlineToken = process.env.OPENBAO_TOKEN;
    const sourceFile = process.env.OPENBAO_TOKEN_FILE;
    if (!inlineToken && !sourceFile) {
      throw new Error('KVM_TEST_OPENBAO=1 requires OPENBAO_TOKEN or OPENBAO_TOKEN_FILE');
    }
    const token = inlineToken ?? (await fs.readFile(sourceFile, 'utf8')).trim();
    openBaoTokenFile = path.join(dataDir, 'openbao-app-token');
    await fs.writeFile(openBaoTokenFile, `${token}\n`, { mode: 0o600 });
  }
  const sshStart = await freePortNear(20_000 + Math.floor(Math.random() * 10_000));
  const hostStart = await freePortNear(31_000 + Math.floor(Math.random() * 10_000));
  const canary = await startCanary();
  const mock = await startMockOpenRouter();

  const sourceImages =
    process.env.KVM_TEST_BASE_DIR ?? path.join(root, 'data/images');
  let seededBase = false;
  if (!buildBase && exists(path.join(sourceImages, 'base.ready')) && exists(path.join(sourceImages, 'base.qcow2'))) {
    await fs.mkdir(path.join(dataDir, 'images'), { recursive: true });
    // A tiny overlay keeps the test isolated and instant, while retaining the
    // production base's packages/disk size as the backing file.
    const created = await run(
      'qemu-img',
      [
        'create',
        '-q',
        '-f',
        'qcow2',
        '-b',
        path.join(sourceImages, 'base.qcow2'),
        '-F',
        'qcow2',
        path.join(dataDir, 'images/base.qcow2'),
      ],
      { timeout: 30_000 },
    );
    if (created.code !== 0) throw new Error(`Could not seed test base: ${created.stderr}`);
    await fs.writeFile(path.join(dataDir, 'images/base.ready'), new Date().toISOString());
    seededBase = true;
  } else if (exists(path.join(sourceImages, 'debian-pristine.qcow2'))) {
    await fs.mkdir(path.join(dataDir, 'images'), { recursive: true });
    const copied = await run(
      'cp',
      [
        '--reflink=auto',
        '--sparse=always',
        path.join(sourceImages, 'debian-pristine.qcow2'),
        path.join(dataDir, 'images/debian-pristine.qcow2'),
      ],
      { timeout: 120_000 },
    );
    if (copied.code !== 0) throw new Error(`Could not seed pristine image: ${copied.stderr}`);
  }

  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    APP_PORT: String(appPort),
    BIND_HOST: '127.0.0.1',
    PORTAL_DOMAIN: 'localhost',
    PUBLIC_PORT: String(appPort),
    SSH_PORT_START: String(sshStart),
    HOST_PORT_START: String(hostStart),
    VM_VCPU: '2',
    VM_RAM_MB: '2048',
    VM_DISK_GB: '20',
    VM_MONITOR_INTERVAL_MS: '500',
    GUEST_PROXY_PORT: String(proxyPort),
    GUEST_PROXY_ALLOW_HOSTS: `127.0.0.1:${canary.port}`,
    GUEST_PROXY_ALLOWED_PORTS: `80,443,${canary.port}`,
    SECRETS_BACKEND: openBaoMode ? 'openbao' : 'local',
    SECRETS_PORT: String(secretsPort),
    ...(openBaoMode
      ? {
          OPENBAO_ADDR: process.env.OPENBAO_ADDR ?? 'http://127.0.0.1:8200',
          OPENBAO_TOKEN_FILE: openBaoTokenFile,
          OPENBAO_KV_MOUNT: process.env.OPENBAO_KV_MOUNT ?? 'ampclone',
          OPENBAO_GUEST_POLICY: process.env.OPENBAO_GUEST_POLICY ?? 'ampclone-guest',
          OPENBAO_GUEST_ROLE: process.env.OPENBAO_GUEST_ROLE ?? 'ampclone-guest',
          OPENBAO_APP_TOKEN_RENEW_SECONDS: '0',
        }
      : {}),
    OPENROUTER_API_KEY: 'test-key',
    OPENROUTER_BASE_URL: mock.url,
    LOG_LEVEL: 'info',
  };

  const ctx = {
    dataDir,
    appPort,
    proxyPort,
    secretsPort,
    openBaoMode,
    sshStart,
    hostStart,
    canaryPort: canary.port,
    canaryServer: canary.server,
    mock,
    env,
    seededBase,
    server: null,
    logFile: path.join(dataDir, 'server.log'),
  };
  return ctx;
}

export async function startServer(ctx) {
  if (ctx.server) throw new Error('server already running');
  const out = fsSync.openSync(ctx.logFile, 'a');
  const child = spawn(process.execPath, ['server/dist/index.js'], {
    cwd: root,
    env: ctx.env,
    stdio: ['ignore', out, out],
  });
  fsSync.closeSync(out);
  ctx.server = child;
  const started = Date.now();
  while (Date.now() - started < 60_000) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited during startup.\n${await readLogTail(ctx)}`);
    }
    try {
      const health = await api(ctx, '/api/health');
      if (health.status === 200) {
        return health.body;
      }
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  throw new Error(`Server did not become healthy.\n${await readLogTail(ctx)}`);
}

export async function stopServer(ctx, { force = false } = {}) {
  const child = ctx.server;
  ctx.server = null;
  if (!child) return;
  if (child.exitCode !== null) return;
  if (force) {
    child.kill('SIGKILL');
  } else {
    child.kill('SIGTERM');
  }
  const deadline = Date.now() + (force ? 10_000 : 120_000);
  while (Date.now() < deadline && child.exitCode === null) {
    await sleep(200);
  }
  if (child.exitCode === null) child.kill('SIGKILL');
  await sleep(300);
}

export async function readLogTail(ctx, lines = 80) {
  try {
    const text = await fs.readFile(ctx.logFile, 'utf8');
    return text.split('\n').slice(-lines).join('\n');
  } catch {
    return '(no server log)';
  }
}

export async function api(ctx, pathName, options = {}) {
  const res = await fetch(`http://127.0.0.1:${ctx.appPort}${pathName}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.body !== undefined && options.headers === undefined
        ? { 'content-type': 'application/json' }
        : {}),
      ...options.headers,
    },
    body:
      options.body === undefined
        ? undefined
        : typeof options.body === 'string' || Buffer.isBuffer(options.body)
          ? options.body
          : JSON.stringify(options.body),
    signal: AbortSignal.timeout(options.timeout ?? 30_000),
  });
  const text = await res.text();
  let body = text;
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    body = text ? JSON.parse(text) : null;
  }
  return { status: res.status, body, headers: res.headers };
}

export async function createThread(ctx, input) {
  const res = await api(ctx, '/api/threads', { method: 'POST', body: input });
  if (res.status !== 200) throw new Error(`Could not create thread: ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function waitForThread(ctx, id, states, timeoutMs = 300_000) {
  const list = Array.isArray(states) ? states : [states];
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const res = await api(ctx, `/api/threads/${id}`);
    if (res.status === 200) {
      last = res.body.thread;
      if (list.includes(last.vmState)) return res.body;
      if (last.vmState === 'error') {
        throw new Error(`Thread ${id} entered error: ${last.vmError}`);
      }
    } else {
      last = res.body;
    }
    await sleep(500);
  }
  throw new Error(
    `Timed out waiting for thread ${id} to reach ${list.join('/')}; last=${JSON.stringify(last)}`,
  );
}

export async function sshExec(ctx, thread, command, { timeout = 60_000 } = {}) {
  if (!thread.sshPort) throw new Error('Thread has no SSH port');
  const result = await run(
    'ssh',
    [
      '-i',
      path.join(ctx.dataDir, 'ssh/id_ed25519'),
      '-o',
      'StrictHostKeyChecking=no',
      '-o',
      'UserKnownHostsFile=/dev/null',
      '-o',
      'LogLevel=ERROR',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=5',
      '-p',
      String(thread.sshPort),
      'agent@127.0.0.1',
      command,
    ],
    { timeout },
  );
  return result;
}

export async function waitForSsh(ctx, thread, timeoutMs = 60_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    const result = await sshExec(ctx, thread, 'true', { timeout: 10_000 });
    if (result.code === 0) return;
    last = result;
    await sleep(500);
  }
  throw new Error(`SSH not reachable: ${last?.stderr ?? ''}`);
}

export async function readMeta(ctx, threadId) {
  const file = path.join(ctx.dataDir, 'vms', threadId, 'meta.json');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export function qemuArgs(pid) {
  const raw = fsSync.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
  return raw.split('\0').filter(Boolean);
}

export async function qemuImgInfo(file) {
  const result = await run('qemu-img', ['info', '-U', '--output=json', file], {
    timeout: 20_000,
  });
  if (result.code !== 0) throw new Error(`qemu-img info failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

export async function qemuSnapshots(file) {
  const result = await run('qemu-img', ['snapshot', '-l', '-U', file], {
    timeout: 20_000,
  });
  if (result.code !== 0) return [];
  return result.stdout
    .split('\n')
    .map((line) => line.match(/^\s*\d+\s+(\S+)\s+/)?.[1])
    .filter((name) => name && name !== 'TAG');
}

export function overlayPath(ctx, threadId) {
  return path.join(ctx.dataDir, 'vms', threadId, 'overlay.qcow2');
}

export function proxyRequest(ctx, { host, path: requestPath = '/', method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ctx.appPort,
        method,
        path: requestPath,
        headers: { host },
        timeout: 15_000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('portal request timed out')));
    req.on('error', reject);
    req.end();
  });
}

// A minimal RFC6455 client: enough for terminal and portal tests, no deps.
export class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.listeners = new Set();
    this.closed = false;
    this.closeError = null;
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('close', () => {
      this.closed = true;
      this.closeError = new Error('WebSocket closed');
      this.rejectAll(this.closeError);
    });
    socket.on('error', (err) => {
      this.closed = true;
      this.closeError = err;
      this.rejectAll(err);
    });
  }

  static async connect(ctx, { path: requestPath, host }) {
    const key = crypto.randomBytes(16).toString('base64');
    const socket = net.connect(ctx.appPort, '127.0.0.1');
    await new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.write(
      `GET ${requestPath} HTTP/1.1\r\n` +
        `Host: ${host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
    );
    const header = await new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        const index = buffer.indexOf('\r\n\r\n');
        if (index !== -1) {
          socket.off('data', onData);
          resolve({ head: buffer.subarray(0, index).toString('utf8'), rest: buffer.subarray(index + 4) });
        }
      };
      socket.on('data', onData);
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('WebSocket handshake closed')));
    });
    if (!/^HTTP\/1\.1 101/.test(header.head)) {
      socket.destroy();
      throw new Error(`WebSocket handshake failed: ${header.head.slice(0, 300)}`);
    }
    const client = new WsClient(socket);
    if (header.rest.length > 0) client.onData(header.rest);
    return client;
  }

  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const opcode = first & 0x0f;
      const masked = Boolean(second & 0x80);
      let length = second & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + length) return;
      const payload = Buffer.from(this.buffer.subarray(offset, offset + length));
      this.buffer = this.buffer.subarray(offset + length);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      if (opcode === 0x1) {
        const text = payload.toString('utf8');
        for (const listener of this.listeners) listener(text);
      } else if (opcode === 0x8) {
        this.socket.end(Buffer.from([0x88, 0x00]));
        this.closed = true;
        this.closeError = new Error('WebSocket closed by peer');
        this.rejectAll(this.closeError);
      } else if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
      }
    }
  }

  sendFrame(opcode, payload) {
    if (this.closed) throw new Error('WebSocket is closed');
    const mask = crypto.randomBytes(4);
    const length = payload.length;
    let header;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    const masked = Buffer.alloc(length);
    for (let i = 0; i < length; i++) masked[i] = payload[i] ^ mask[i % 4];
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  sendText(text) {
    this.sendFrame(0x1, Buffer.from(text, 'utf8'));
  }

  onMessage(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  waitFor(predicate, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error('Timed out waiting for WebSocket message'));
      }, timeoutMs);
      const unsubscribe = this.onMessage((text) => {
        let value = text;
        try {
          value = JSON.parse(text);
        } catch {
          /* keep raw */
        }
        let matched = false;
        try {
          matched = predicate(value);
        } catch {
          matched = false;
        }
        if (matched) {
          clearTimeout(timer);
          unsubscribe();
          resolve(value);
        }
      });
      if (this.closed) {
        clearTimeout(timer);
        unsubscribe();
        reject(this.closeError ?? new Error('WebSocket closed'));
      }
    });
  }

  rejectAll(err) {
    for (const listener of [...this.listeners]) {
      // listeners are message callbacks; waiters time out or see close via
      // their own state. Nothing to reject directly here.
      void listener;
    }
    this.listeners.clear();
  }

  close() {
    if (this.closed) return;
    try {
      this.sendFrame(0x8, Buffer.alloc(0));
    } catch {
      /* ignore */
    }
    this.closed = true;
    this.socket.destroy();
  }
}

export async function cleanupEnvironment(ctx) {
  try {
    await stopServer(ctx).catch(() => {});
  } finally {
    const pids = qemuPidsForDataDir(ctx.dataDir);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
    }
    await ctx.mock.stop().catch(() => {});
    ctx.canaryServer.close();
    await fs.rm(ctx.dataDir, { recursive: true, force: true });
  }
}
