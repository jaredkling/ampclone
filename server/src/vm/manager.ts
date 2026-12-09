import { execFile, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Portal, Thread } from '@klamp/shared';
import { config, guestProxyUrl, paths } from '../config.js';
import {
  addMessage,
  getThread,
  getEffectiveSettings,
  hostPortInUse,
  listPortals,
  listThreads,
  setThreadVmState,
  sshPortInUse,
  updateThread,
} from '../db.js';
import { installAgentAssets } from '../agent-assets.js';
import { broadcast } from '../events.js';
import { secretLog } from '../log.js';
import { auditSecretAccess } from '../secret-audit.js';
import { installSecretHelper } from '../secrets.js';
import { getSecretStore } from '../store.js';
import { withTrace } from '../trace.js';
import {
  errorMessage,
  fileExists,
  ensureDir,
  mapLimit,
  Mutex,
  now,
  shellQuote,
  sleep,
} from '../util.js';
import {
  BASE_READY_MARKER,
  PRISTINE_IMAGE,
  baseArgs,
  commandExists,
  createOverlay,
  createSeedIso,
  ensureDirs,
  ensurePristineImage,
  ensureSshKey,
  isPidAlive,
  isPortFree,
  listSnapshots,
  qemuImgInfo,
  spawnQemu,
  waitForExit,
} from './images.js';
import { QmpClient } from './qmp.js';
import { execRemote, waitForSsh } from './ssh.js';

const SNAPSHOT = 'klampstate';
const LEGACY_SNAPSHOT = 'ampstate';

/** Prefer the new snapshot name, but keep resuming VMs saved before the rebrand. */
function findSnapshot(snapshots: string[]): string | undefined {
  return snapshots.includes(SNAPSHOT)
    ? SNAPSHOT
    : snapshots.includes(LEGACY_SNAPSHOT)
      ? LEGACY_SNAPSHOT
      : undefined;
}
const execFileAsync = promisify(execFile);

interface VmMeta {
  pid?: number;
  sshPort?: number;
  startedAt?: number;
  suspended?: boolean;
  bootedAt?: number;
  /** OpenBao token accessor used to revoke this VM's guest token on delete/reset. */
  secretAccessor?: string;
}

export interface ProvisionOptions {
  repository?: string;
}

export class VmManager {
  private locks = new Map<string, Mutex>();
  private pending = new Map<string, Promise<void>>();
  private lastActivity = new Map<string, number>();
  private children = new Map<string, ChildProcess>();
  private baseLock = new Mutex();
  private basePromise: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private activeRunChecker: (threadId: string) => boolean = () => false;
  private shuttingDown = false;
  private guestProxyPort: number | null = null;
  private guestProxyCmd: string | null = null;
  private secretBrokerPort: number | null = null;
  private secretBridgeCmd: string | null = null;
  private portLock = new Mutex();
  private reservedHostPorts = new Set<number>();

  async init(): Promise<void> {
    await ensureDirs();
    await ensureSshKey();
    // If the app died while preparing the base image, the builder QEMU may
    // still be holding the base disk. Stop it before it can be rebuilt.
    const builderPidFile = path.join(paths.images, 'builder', 'qemu.pid');
    if (fs.existsSync(builderPidFile)) {
      const pid = Number(fs.readFileSync(builderPidFile, 'utf8').trim());
      if (pid && isPidAlive(pid)) {
        console.warn(`[image] stopping orphaned base builder pid ${pid}`);
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
      }
    }
    const [qemu, mkisofs] = await Promise.all([
      commandExists(config.qemuBin),
      commandExists(config.mkisofsBin, '-version'),
    ]);
    if (!qemu) console.error(`[vm] ${config.qemuBin} not found — VMs will not start`);
    if (!mkisofs) console.error(`[vm] ${config.mkisofsBin} not found — cloud-init seeds cannot be created`);
    await this.reconcile();
  }

  setActiveRunChecker(fn: (threadId: string) => boolean): void {
    this.activeRunChecker = fn;
  }

  setGuestProxy(port: number | null, cmd: string | null = null): void {
    this.guestProxyPort = port;
    this.guestProxyCmd = cmd;
  }

  setSecretsBroker(port: number | null, cmd: string | null = null): void {
    this.secretBrokerPort = port;
    this.secretBridgeCmd = cmd;
  }

  private lockFor(id: string): Mutex {
    let lock = this.locks.get(id);
    if (!lock) {
      lock = new Mutex();
      this.locks.set(id, lock);
    }
    return lock;
  }

  private metaPath(id: string): string {
    return path.join(paths.vm(id), 'meta.json');
  }

  private async readMeta(id: string): Promise<VmMeta> {
    try {
      return JSON.parse(await fsp.readFile(this.metaPath(id), 'utf8')) as VmMeta;
    } catch {
      return {};
    }
  }

  private async writeMeta(id: string, meta: VmMeta): Promise<void> {
    await ensureDir(paths.vm(id));
    await fsp.writeFile(this.metaPath(id), JSON.stringify(meta, null, 2));
  }

  private async revokeSecretAccessor(
    accessor: string | undefined,
    threadId?: string,
  ): Promise<void> {
    if (!accessor) return;
    await withTrace({ actor: 'system', threadId }, async () => {
      const started = Date.now();
      try {
        const store = getSecretStore();
        await store.revokeGuestCredential(accessor);
        auditSecretAccess({
          action: 'token.revoke',
          threadId,
          outcome: 'ok',
          durationMs: Date.now() - started,
          detail: store.kind,
        });
      } catch (err) {
        auditSecretAccess({
          action: 'token.revoke',
          threadId,
          outcome: 'error',
          durationMs: Date.now() - started,
          error: errorMessage(err),
        });
      }
    });
  }

  /**
   * Mint/install a guest credential and return the accessor to persist. The
   * previous accessor is only revoked after the new credential is installed,
   * so a transient failure leaves the VM with its working token.
   */
  private async refreshSecretCredential(
    id: string,
    sshPort: number,
    meta: VmMeta,
  ): Promise<string | undefined> {
    return withTrace({ actor: 'system', threadId: id }, async () => {
      if (!config.secrets.enabled) {
        await this.revokeSecretAccessor(meta.secretAccessor, id);
        return undefined;
      }
      try {
        const result = await installSecretHelper(sshPort, id);
        const store = getSecretStore();
        if (result.accessor) {
          if (meta.secretAccessor && meta.secretAccessor !== result.accessor) {
            await this.revokeSecretAccessor(meta.secretAccessor, id);
          }
          return result.accessor;
        }
        if (store.kind === 'local') {
          await this.revokeSecretAccessor(meta.secretAccessor, id);
          return undefined;
        }
        return meta.secretAccessor;
      } catch (err) {
        secretLog.warn(
          { threadId: id, error: errorMessage(err) },
          'could not install secret helper',
        );
        return meta.secretAccessor;
      }
    });
  }

  private setState(id: string, state: Parameters<typeof setThreadVmState>[1], error: string | null = null): void {
    setThreadVmState(id, state, error);
    broadcast({ type: 'vm.state', threadId: id, state, error });
    broadcast({ type: 'thread.updated', threadId: id });
  }

  touch(id: string): void {
    const ts = now();
    const previous = this.lastActivity.get(id) ?? 0;
    this.lastActivity.set(id, ts);
    if (ts - previous > 10_000) {
      try {
        updateThread(id, {});
      } catch {
        /* ignore */
      }
    }
  }

  async diskBytes(id: string): Promise<number> {
    const info = await qemuImgInfo(path.join(paths.vm(id), 'overlay.qcow2'));
    return info?.actualSize ?? 0;
  }

  baseStatus(): { ready: boolean; pristine: boolean; qemu: boolean } {
    return {
      ready: fs.existsSync(BASE_READY_MARKER),
      pristine: fs.existsSync(PRISTINE_IMAGE),
      qemu: true,
    };
  }

  // -------------------------------------------------------------------------
  // Base image: download once, then bake a prepared overlay with dev tools.
  // Threads get CoW overlays backed by the prepared image.
  // -------------------------------------------------------------------------

  async ensurePreparedBase(): Promise<void> {
    if (fs.existsSync(BASE_READY_MARKER)) return;
    if (this.basePromise) return this.basePromise;
    this.basePromise = this.baseLock
      .run(async () => {
        if (fs.existsSync(BASE_READY_MARKER)) return;
        await ensurePristineImage();
        await this.buildPreparedBase();
      })
      .finally(() => {
        this.basePromise = null;
      });
    return this.basePromise;
  }

  private async buildPreparedBase(): Promise<void> {
    const builderDir = path.join(paths.images, 'builder');
    await fsp.rm(builderDir, { recursive: true, force: true });
    await ensureDir(builderDir);
    const base = paths.baseImage;
    if (!(await fileExists(base))) {
      await createOverlay(base, PRISTINE_IMAGE);
    }
    const targetDiskBytes = Math.max(10, config.vm.diskGb) * 1024 * 1024 * 1024;
    const baseInfo = await qemuImgInfo(base);
    if (baseInfo && baseInfo.virtualSize < targetDiskBytes) {
      // Grow the root disk so coding workloads are not cramped at the Debian
      // cloud image's default 3GB. cloud-init/growpart expands the filesystem
      // on first boot.
      await execFileAsync(config.qemuImgBin, ['resize', base, `${config.vm.diskGb}G`]);
    }
    const pubKey = await fsp.readFile(paths.sshPubKey, 'utf8');
    const seed = await createSeedIso(builderDir, 'klamp-builder', pubKey, {
      installPackages: true,
    });
    const sshPort = await this.allocatePort(config.sshPortStart, (p) => !sshPortInUse(p));
    const qmpPath = path.join(builderDir, 'qmp.sock');
    const args = baseArgs({
      name: 'base-builder',
      vcpu: Math.max(2, Math.min(config.vm.vcpu, 8)),
      ramMb: Math.max(2048, config.vm.ramMb),
      disk: base,
      seed,
      qmpPath,
      hostForwards: [{ hostPort: sshPort, guestPort: 22 }],
    });
    console.log('[image] building prepared base image (installing dev tools, ~2-5 min)…');
    const { pid } = spawnQemu(args, path.join(builderDir, 'qemu.log'));
    try {
      await waitForSsh(sshPort, 300_000);
      const cloudInit = await execRemote(sshPort, 'sudo cloud-init status --wait', {
        timeoutSeconds: 900,
        cwd: '/home/agent',
        maxOutput: 20_000,
      });
      console.log(`[image] cloud-init finished: ${cloudInit.stdout.trim() || cloudInit.code}`);
      const prep = await execRemote(
        sshPort,
        ['sudo cloud-init clean --logs --seed || true', 'sync'].join(' && '),
        { timeoutSeconds: 120, cwd: '/home/agent' },
      );
      if (prep.code !== 0) console.warn(`[image] prep step exited ${prep.code}: ${prep.stderr}`);
      const poweroff = await execRemote(sshPort, 'sudo poweroff', {
        timeoutSeconds: 15,
        cwd: '/home/agent',
      }).catch(() => null);
      void poweroff;
      if (!(await waitForExit(pid, 90_000))) {
        try {
          const qmp = await QmpClient.connect(qmpPath);
          await qmp.negotiate();
          await qmp.execute('quit', {}, 5000);
          qmp.close();
        } catch {
          process.kill(pid, 'SIGKILL');
        }
        await waitForExit(pid, 15_000);
      }
      await fsp.writeFile(BASE_READY_MARKER, new Date().toISOString());
      console.log('[image] prepared base image ready');
    } catch (err) {
      console.error('[image] failed to build prepared base image:', errorMessage(err));
      try {
        if (isPidAlive(pid)) process.kill(pid, 'SIGKILL');
      } catch {
        /* ignore */
      }
      await fsp.rm(base, { force: true });
      throw new Error(`Failed to prepare base image: ${errorMessage(err)}`);
    } finally {
      await fsp.rm(path.join(builderDir, 'seed'), { recursive: true, force: true });
    }
  }

  // -------------------------------------------------------------------------
  // Provisioning / start
  // -------------------------------------------------------------------------

  provision(thread: Thread, opts: ProvisionOptions = {}): Promise<void> {
    const existing = this.pending.get(thread.id);
    if (existing) return existing;
    const promise = this.lockFor(thread.id)
      .run(async () => {
        if (opts.repository) {
          await ensureDir(paths.vm(thread.id));
          await fsp.writeFile(path.join(paths.vm(thread.id), 'repository.txt'), opts.repository);
        }
        await this.start(thread.id, true);
      })
      .catch(async (err) => {
        const message = errorMessage(err);
        console.error(`[vm ${thread.id}] provisioning failed: ${message}`);
        this.setState(thread.id, 'error', message);
      })
      .finally(() => {
        this.pending.delete(thread.id);
      });
    this.pending.set(thread.id, promise);
    return promise;
  }

  async ensureRunning(id: string): Promise<Thread> {
    if (this.shuttingDown) throw new Error('Server is shutting down');
    const pending = this.pending.get(id);
    if (pending) {
      await pending;
      const thread = getThread(id);
      if (!thread) throw new Error('Thread not found');
      if (thread.vmState !== 'running') {
        throw new Error(thread.vmError || `VM is ${thread.vmState}`);
      }
      return thread;
    }
    const promise = this.lockFor(id)
      .run(() => this.start(id, false))
      .finally(() => {
        this.pending.delete(id);
      });
    this.pending.set(id, promise);
    await promise;
    const thread = getThread(id);
    if (!thread) throw new Error('Thread not found');
    if (thread.vmState !== 'running') throw new Error(thread.vmError || `VM is ${thread.vmState}`);
    return thread;
  }

  private async start(id: string, _fromProvision: boolean): Promise<void> {
    const thread = getThread(id);
    if (!thread) throw new Error('Thread not found');
    const meta = await this.readMeta(id);
    const overlay = path.join(paths.vm(id), 'overlay.qcow2');

    if (thread.vmState === 'running' && meta.pid && isPidAlive(meta.pid)) {
      this.touch(id);
      return;
    }
    if (meta.pid && isPidAlive(meta.pid)) {
      // Old process is alive but we have no child handle (e.g. adopted after
      // a restart). It is still usable.
      this.setState(id, 'running');
      this.touch(id);
      return;
    }

    if (!fs.existsSync(BASE_READY_MARKER)) {
      this.setState(id, 'provisioning', null);
      await this.ensurePreparedBase();
    }
    this.setState(id, 'starting', null);

    await ensureDir(paths.vm(id));
    let sshPort = thread.sshPort;
    if (!sshPort) {
      // Serialize allocation + DB reservation across concurrently-created
      // threads; otherwise two starts can pick the same host port.
      sshPort = await this.portLock.run(async () => {
        const port = await this.allocatePort(config.sshPortStart, (p) => !sshPortInUse(p));
        updateThread(id, { sshPort: port });
        return port;
      });
    }

    if (!(await fileExists(overlay))) {
      await createOverlay(overlay, paths.baseImage);
      meta.suspended = false;
    }

    const seedPath = path.join(paths.vm(id), 'seed.iso');
    if (!(await fileExists(seedPath))) {
      const pubKey = await fsp.readFile(paths.sshPubKey, 'utf8');
      await createSeedIso(paths.vm(id), `klamp-${thread.slug}`, pubKey, {
        proxyUrl: config.guestProxy.enabled ? guestProxyUrl : undefined,
      });
    }

    const snapshots = await listSnapshots(overlay);
    const snapshot = findSnapshot(snapshots);
    const canResume = Boolean(meta.suspended) && Boolean(snapshot);

    if (!canResume && snapshot) {
      // A snapshot from a previous shutdown would keep using disk/RAM state we
      // no longer want. Drop it before a cold boot.
      try {
        await execFileAsync(config.qemuImgBin, ['snapshot', '-d', snapshot, overlay]);
      } catch (err) {
        console.warn(`[vm ${id}] could not delete stale snapshot: ${errorMessage(err)}`);
      }
    }

    const portals = listPortals(id);
    const forwards = [
      { hostPort: sshPort, guestPort: 22 },
      ...portals.map((p) => ({ hostPort: p.hostPort, guestPort: p.port })),
    ];
    const qmpPath = path.join(paths.vm(id), 'qmp.sock');
    await fsp.rm(qmpPath, { force: true });
    if (config.guestProxy.enabled && (!this.guestProxyPort || !this.guestProxyCmd)) {
      throw new Error('Guest egress proxy is enabled but not running');
    }
    if (config.secrets.enabled && (!this.secretBrokerPort || !this.secretBridgeCmd)) {
      throw new Error('Secrets broker is enabled but not running');
    }
    const args = baseArgs({
      name: thread.slug,
      uuid: thread.id,
      vcpu: thread.vcpu || config.vm.vcpu,
      ramMb: thread.ramMb || config.vm.ramMb,
      disk: overlay,
      seed: seedPath,
      qmpPath,
      hostForwards: forwards,
      loadSnapshot: canResume ? snapshot : undefined,
      restricted: config.guestProxy.enabled,
      guestProxyCmd: this.guestProxyCmd ?? undefined,
      guestForwards:
        config.secrets.enabled && this.secretBridgeCmd
          ? [
              {
                host: config.secrets.guestHost,
                guestPort: config.secrets.guestPort,
                cmd: this.secretBridgeCmd,
              },
            ]
          : [],
    });

    const { pid, child } = spawnQemu(args, path.join(paths.vm(id), 'qemu.log'));
    this.children.set(id, child);
    await this.writeMeta(id, {
      pid,
      sshPort,
      startedAt: now(),
      suspended: false,
      bootedAt: canResume ? meta.bootedAt : now(),
    });
    this.touch(id);

    child.on('exit', (code, signal) => {
      this.children.delete(id);
      const current = getThread(id);
      if (!current) return;
      if (this.shuttingDown) return;
      if (current.vmState === 'suspending' || current.vmState === 'stopped' || current.vmState === 'suspended') {
        return;
      }
      const message = `QEMU exited unexpectedly (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''}). See the VM log.`;
      console.error(`[vm ${id}] ${message}`);
      this.setState(id, 'stopped', message);
    });

    const bootTimeout = canResume ? 120_000 : 300_000;
    try {
      await waitForSsh(sshPort, bootTimeout);
    } catch (err) {
      // A QEMU that is up but unreachable must not be left half-managed:
      // otherwise the next start would "adopt" it and never recover.
      this.setState(id, 'error', errorMessage(err));
      try {
        const qmp = await QmpClient.connect(qmpPath);
        await qmp.negotiate();
        await qmp.execute('quit', {}, 5000);
        qmp.close();
      } catch {
        /* fall through to kill */
      }
      if (!(await waitForExit(pid, 10_000))) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* ignore */
        }
        await waitForExit(pid, 5_000);
      }
      await this.writeMeta(id, { ...(await this.readMeta(id)), pid: undefined, suspended: false });
      throw err;
    }

    try {
      await installAgentAssets(sshPort);
    } catch (err) {
      console.warn(`[vm ${id}] could not install artifact assets: ${errorMessage(err)}`);
    }

    if (!canResume) {
      // Wait for cloud-init so the toolchain/proxy from the base seed is ready.
      const cloudInit = await execRemote(sshPort, 'sudo cloud-init status --wait', {
        timeoutSeconds: 900,
        cwd: '/home/agent',
        maxOutput: 20_000,
      }).catch((err) => ({
        code: -1,
        stdout: '',
        stderr: errorMessage(err),
        timedOut: false,
        durationMs: 0,
        command: '',
      }));
      if (cloudInit.code !== 0) {
        console.warn(`[vm ${id}] cloud-init status ${cloudInit.code}: ${cloudInit.stdout}${cloudInit.stderr}`);
      }
    }

    // Install/refresh the helper before cloning a repository so private HTTPS
    // repos can use the git credential helper from the first clone.
    const secretAccessor = await this.refreshSecretCredential(id, sshPort, meta);

    if (!canResume) {
      await this.setupWorkspace(thread.id, sshPort);
    }

    this.setState(id, 'running');
    await this.writeMeta(id, {
      pid,
      sshPort,
      startedAt: now(),
      suspended: false,
      bootedAt: canResume ? meta.bootedAt : now(),
      secretAccessor,
    });
    this.touch(id);
    console.log(`[vm ${id}] running on ssh port ${sshPort}${canResume ? ' (resumed)' : ''}`);
  }

  private async setupWorkspace(threadId: string, sshPort: number): Promise<void> {
    const repoFile = path.join(paths.vm(threadId), 'repository.txt');
    if (!(await fileExists(repoFile))) return;
    const repository = (await fsp.readFile(repoFile, 'utf8')).trim();
    if (!repository) return;
    const repoName =
      repository
        .replace(/\/+$/, '')
        .split('/')
        .pop()
        ?.replace(/\.git$/, '') || 'repo';
    const target = `/home/agent/workspace/${repoName}`;
    try {
      const result = await execRemote(
        sshPort,
        `if [ -d ${shellQuote(target)}/.git ]; then echo exists; else git clone --depth 1 ${shellQuote(repository)} ${shellQuote(target)}; fi`,
        { cwd: '/home/agent/workspace', timeoutSeconds: 300 },
      );
      if (result.code === 0) {
        updateThread(threadId, { workdir: target });
        await fsp.rm(repoFile, { force: true });
        console.log(`[vm ${threadId}] cloned ${repository} into ${target}`);
      } else {
        console.warn(`[vm ${threadId}] git clone failed: ${result.stderr}`);
        addMessage(
          threadId,
          {
            role: 'system',
            content: `Could not clone ${repository}:\n${result.stderr.slice(0, 2000)}`,
          },
          { meta: { model: 'system' } },
        );
      }
    } catch (err) {
      console.warn(`[vm ${threadId}] git clone error: ${errorMessage(err)}`);
    }
  }

  private async allocatePort(start: number, available: (port: number) => boolean): Promise<number> {
    for (let port = start; port < start + 2000; port++) {
      if ((await isPortFree(port)) && available(port)) return port;
    }
    throw new Error(`No free port found starting at ${start}`);
  }

  async allocateHostPort(): Promise<number> {
    return this.portLock.run(async () => {
      const port = await this.allocatePort(
        config.hostPortStart,
        (p) => !hostPortInUse(p) && !this.reservedHostPorts.has(p),
      );
      // Hold the reservation until the caller has inserted the portal row.
      this.reservedHostPorts.add(port);
      return port;
    });
  }

  releaseHostPort(port: number): void {
    this.reservedHostPorts.delete(port);
  }

  // -------------------------------------------------------------------------
  // Suspend / stop / destroy
  // -------------------------------------------------------------------------

  async suspend(id: string): Promise<void> {
    const pending = this.pending.get(id);
    if (pending) await pending.catch(() => undefined);
    return this.lockFor(id).run(async () => {
      const thread = getThread(id);
      if (!thread) return;
      const meta = await this.readMeta(id);
      const pid = meta.pid;
      if (thread.vmState !== 'running' || !pid || !isPidAlive(pid)) {
        if (thread.vmState === 'running') this.setState(id, 'stopped', null);
        return;
      }
      this.setState(id, 'suspending');
      // Flush guest filesystems before snapshotting. Even though savevm
      // captures RAM, a later "shut down" may drop the memory snapshot, so
      // anything only in the guest page cache would otherwise be lossy.
      if (thread.sshPort) {
        const sync = await execRemote(thread.sshPort, 'sync', {
          timeoutSeconds: 30,
          cwd: '/home/agent',
        }).catch((err) => {
          console.warn(`[vm ${id}] guest sync failed: ${errorMessage(err)}`);
          return null;
        });
        if (sync && sync.code !== 0) {
          console.warn(`[vm ${id}] guest sync exited ${sync.code}: ${sync.stderr}`);
        }
      }
      const overlay = path.join(paths.vm(id), 'overlay.qcow2');
      const qmpPath = path.join(paths.vm(id), 'qmp.sock');
      let saved = false;
      let qmp: QmpClient | null = null;
      try {
        qmp = await QmpClient.connect(qmpPath);
        await qmp.negotiate();
        console.log(`[vm ${id}] saving VM state…`);
        await qmp.hmp(`savevm ${SNAPSHOT}`, 180_000);
        saved = true;
      } catch (err) {
        console.warn(`[vm ${id}] savevm failed, falling back to shutdown: ${errorMessage(err)}`);
        try {
          await qmp?.execute('system_powerdown', {}, 5000);
        } catch {
          /* ignore */
        }
      }
      try {
        if (saved) {
          await qmp?.execute('quit', {}, 10_000);
        } else if (!(await waitForExit(pid, 45_000))) {
          await qmp?.execute('quit', {}, 10_000).catch(() => undefined);
        }
        // Do not report "suspended" until the process (and its qcow2 locks)
        // are actually gone; otherwise start/suspend races are possible.
        if (!(await waitForExit(pid, 15_000))) {
          process.kill(pid, 'SIGKILL');
          await waitForExit(pid, 5_000);
        }
      } catch (err) {
        console.warn(`[vm ${id}] quit failed: ${errorMessage(err)}`);
        try {
          if (isPidAlive(pid)) process.kill(pid, 'SIGKILL');
          await waitForExit(pid, 5_000);
        } catch {
          /* ignore */
        }
      }
      qmp?.close();
      if (!saved) {
        // A failed/partial save would waste disk without being resumable.
        await execFileAsync(config.qemuImgBin, ['snapshot', '-d', SNAPSHOT, overlay]).catch(
          () => undefined,
        );
      } else {
        // Once klampstate is safely saved, the pre-rebrand snapshot is stale.
        await execFileAsync(config.qemuImgBin, ['snapshot', '-d', LEGACY_SNAPSHOT, overlay]).catch(
          () => undefined,
        );
      }
      await this.writeMeta(id, { ...meta, suspended: saved, pid: undefined });
      this.setState(id, saved ? 'suspended' : 'stopped');
      console.log(`[vm ${id}] ${saved ? 'suspended (state saved)' : 'stopped'}`);
    });
  }

  async shutdown(id: string): Promise<void> {
    const pending = this.pending.get(id);
    if (pending) await pending.catch(() => undefined);
    return this.lockFor(id).run(async () => {
      let thread = getThread(id);
      if (!thread) return;
      let meta = await this.readMeta(id);
      const overlay = path.join(paths.vm(id), 'overlay.qcow2');

      // A suspended VM may have dirty data only in its saved RAM. To shut it
      // down without data loss, restore it briefly, let systemd power off
      // cleanly, then discard the snapshot.
      const snapshots = await listSnapshots(overlay);
      if (thread.vmState === 'suspended' && meta.suspended && findSnapshot(snapshots)) {
        console.log(`[vm ${id}] resuming suspended VM for clean shutdown…`);
        await this.start(id, false);
        thread = getThread(id);
        if (!thread) return;
        meta = await this.readMeta(id);
      }

      const pid = meta.pid;
      if (thread.vmState === 'running' && pid && isPidAlive(pid)) {
        this.setState(id, 'suspending');
        const qmpPath = path.join(paths.vm(id), 'qmp.sock');
        let qmp: QmpClient | null = null;
        try {
          qmp = await QmpClient.connect(qmpPath);
          await qmp.negotiate();
          await qmp.execute('system_powerdown', {}, 5000);
        } catch (err) {
          console.warn(`[vm ${id}] graceful shutdown failed: ${errorMessage(err)}`);
        }
        if (!(await waitForExit(pid, 45_000))) {
          try {
            await qmp?.execute('quit', {}, 5000);
          } catch {
            /* ignore */
          }
          if (!(await waitForExit(pid, 10_000))) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              /* ignore */
            }
          }
        }
        qmp?.close();
      }
      // A clean shutdown does not need the memory snapshot; dropping it keeps
      // suspended-thread disk usage from accumulating. Deleting an internal
      // snapshot frees clusters logically but does not shrink the qcow2 file,
      // so compact the (now small) overlay afterwards.
      let droppedSnapshot = false;
      const staleSnapshot = findSnapshot(await listSnapshots(overlay));
      if (staleSnapshot) {
        try {
          await execFileAsync(config.qemuImgBin, ['snapshot', '-d', staleSnapshot, overlay]);
          droppedSnapshot = true;
        } catch (err) {
          console.warn(`[vm ${id}] could not drop snapshot: ${errorMessage(err)}`);
        }
      }
      if (droppedSnapshot) await this.compactOverlay(id, overlay);
      await this.writeMeta(id, { ...meta, pid: undefined, suspended: false });
      this.setState(id, 'stopped');
    });
  }

  private async compactOverlay(id: string, overlay: string): Promise<void> {
    const tmp = `${overlay}.compact`;
    await fsp.rm(tmp, { force: true });
    try {
      await execFileAsync(
        config.qemuImgBin,
        ['convert', '-q', '-O', 'qcow2', '-B', paths.baseImage, '-F', 'qcow2', overlay, tmp],
        { timeout: 10 * 60_000 },
      );
      await fsp.rename(tmp, overlay);
      console.log(`[vm ${id}] compacted overlay after snapshot removal`);
    } catch (err) {
      console.warn(`[vm ${id}] overlay compaction failed: ${errorMessage(err)}`);
      await fsp.rm(tmp, { force: true });
    }
  }

  async reset(id: string): Promise<void> {
    await this.shutdown(id);
    const meta = await this.readMeta(id);
    await this.revokeSecretAccessor(meta.secretAccessor, id);
    await this.lockFor(id).run(async () => {
      await fsp.rm(path.join(paths.vm(id), 'overlay.qcow2'), { force: true });
      await fsp.rm(path.join(paths.vm(id), 'meta.json'), { force: true });
      await fsp.rm(path.join(paths.vm(id), 'repository.txt'), { force: true });
    });
    this.setState(id, 'stopped');
  }

  async destroy(id: string): Promise<void> {
    await this.suspend(id).catch(() => undefined);
    await this.shutdown(id).catch(() => undefined);
    const meta = await this.readMeta(id);
    await this.revokeSecretAccessor(meta.secretAccessor, id);
    await fsp.rm(paths.vm(id), { recursive: true, force: true });
    this.locks.delete(id);
    this.lastActivity.delete(id);
  }

  // -------------------------------------------------------------------------
  // Port forwards / portals
  // -------------------------------------------------------------------------

  async addForward(thread: Thread, portal: Portal): Promise<void> {
    if (thread.vmState !== 'running') return;
    const qmpPath = path.join(paths.vm(thread.id), 'qmp.sock');
    try {
      const qmp = await QmpClient.connect(qmpPath);
      await qmp.negotiate();
      await qmp.hmp(
        `hostfwd_add net0 tcp:127.0.0.1:${portal.hostPort}-:${portal.port}`,
      );
      qmp.close();
    } catch (err) {
      console.warn(`[portal] could not add forward: ${errorMessage(err)}`);
    }
  }

  async removeForward(thread: Thread, portal: Portal): Promise<void> {
    if (thread.vmState !== 'running') return;
    const qmpPath = path.join(paths.vm(thread.id), 'qmp.sock');
    try {
      const qmp = await QmpClient.connect(qmpPath);
      await qmp.negotiate();
      await qmp.hmp(
        `hostfwd_remove net0 tcp:127.0.0.1:${portal.hostPort}`,
      );
      qmp.close();
    } catch (err) {
      console.warn(`[portal] could not remove forward: ${errorMessage(err)}`);
    }
  }

  // -------------------------------------------------------------------------
  // Idle suspend
  // -------------------------------------------------------------------------

  startIdleMonitor(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      void this.checkIdle();
    }, Math.max(250, config.vm.monitorIntervalMs));
    this.idleTimer.unref();
  }

  private async checkIdle(): Promise<void> {
    const { idleSuspendSeconds } = getEffectiveSettings();
    const threads = listThreads().filter((t) => t.vmState === 'running');
    for (const thread of threads) {
      // Adopted QEMU processes have no ChildProcess handle, so watch the pid
      // here. Managed VMs normally report through their exit handler first.
      const meta = await this.readMeta(thread.id);
      if (!meta.pid || !isPidAlive(meta.pid)) {
        console.warn(`[vm ${thread.id}] QEMU pid is gone; marking stopped`);
        this.setState(
          thread.id,
          'stopped',
          'QEMU process exited unexpectedly. See the VM log.',
        );
        continue;
      }
      if (idleSuspendSeconds <= 0) continue;
      if (this.activeRunChecker(thread.id)) continue;
      const last = Math.max(this.lastActivity.get(thread.id) ?? 0, thread.lastActivityAt, thread.updatedAt);
      if (now() - last > idleSuspendSeconds * 1000) {
        console.log(
          `[vm ${thread.id}] idle for ${Math.round((now() - last) / 1000)}s, suspending`,
        );
        await this.suspend(thread.id).catch((err) =>
          console.warn(`[vm ${thread.id}] idle suspend failed: ${errorMessage(err)}`),
        );
      }
    }
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    if (this.idleTimer) clearInterval(this.idleTimer);
    const running = listThreads().filter((t) =>
      ['running', 'starting', 'suspending'].includes(t.vmState),
    );
    console.log(`[vm] suspending ${running.length} running VM(s) before exit…`);
    await mapLimit(running, 3, (thread) =>
      this.suspend(thread.id).catch((err) => {
        console.warn(`[vm ${thread.id}] shutdown suspend failed: ${errorMessage(err)}`);
      }),
    );
  }

  // -------------------------------------------------------------------------
  // Reconciliation after a restart
  // -------------------------------------------------------------------------

  private async reconcile(): Promise<void> {
    for (const thread of listThreads()) {
      if (!['running', 'starting', 'suspending', 'provisioning'].includes(thread.vmState)) continue;
      const meta = await this.readMeta(thread.id);
      const overlay = path.join(paths.vm(thread.id), 'overlay.qcow2');
      if (meta.pid && isPidAlive(meta.pid)) {
        console.log(`[vm ${thread.id}] adopting running qemu pid ${meta.pid}`);
        this.lastActivity.set(thread.id, thread.lastActivityAt);
        this.setState(thread.id, 'running');
        if (meta.sshPort) {
          void installAgentAssets(meta.sshPort).catch((err) =>
            console.warn(
              `[vm ${thread.id}] could not refresh artifact assets: ${errorMessage(err)}`,
            ),
          );
          const secretAccessor = await this.refreshSecretCredential(
            thread.id,
            meta.sshPort,
            meta,
          );
          if (secretAccessor !== meta.secretAccessor) {
            await this.writeMeta(thread.id, { ...meta, secretAccessor });
          }
        }
        continue;
      }
      const snapshots = await listSnapshots(overlay);
      const suspended = Boolean(meta.suspended) && Boolean(findSnapshot(snapshots));
      console.log(
        `[vm ${thread.id}] reconciled from ${thread.vmState} to ${suspended ? 'suspended' : 'stopped'}`,
      );
      this.setState(thread.id, suspended ? 'suspended' : 'stopped', null);
    }
  }
}

export const vm = new VmManager();
