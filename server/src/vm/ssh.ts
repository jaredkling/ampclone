import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';
import type { ClientChannel, SFTPWrapper } from 'ssh2';
import type { FileEntry } from '@klamp/shared';
import { config, paths } from '../config.js';
import { shellQuote, truncate } from '../util.js';

const { Client } = ssh2;

const MAX_BUFFER = 1_000_000;

export interface ExecOptions {
  cwd?: string;
  timeoutSeconds?: number;
  maxOutput?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
  aborted?: boolean;
  durationMs: number;
  command: string;
}

function connectConfig(sshPort: number) {
  return {
    host: '127.0.0.1',
    port: sshPort,
    username: config.vm.sshUser,
    privateKey: fs.readFileSync(paths.sshKey),
    readyTimeout: 10_000,
    keepaliveInterval: 5000,
    // VMs are local and ephemeral; host key pinning adds no value here.
    hostVerifier: () => true,
  };
}

export function connectSsh(sshPort: number): Promise<InstanceType<typeof Client>> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    const timer = setTimeout(() => {
      conn.end();
      reject(new Error('SSH connection timed out'));
    }, 12_000);
    conn.once('ready', () => {
      clearTimeout(timer);
      resolve(conn);
    });
    conn.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    conn.connect(connectConfig(sshPort));
  });
}

export async function waitForSsh(sshPort: number, timeoutMs = 240_000): Promise<void> {
  const start = Date.now();
  let lastError: unknown = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const conn = await connectSsh(sshPort);
      conn.end();
      return;
    } catch (err) {
      lastError = err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error(`VM did not become reachable over SSH: ${String(lastError)}`);
}

function withConnection<T>(
  sshPort: number,
  fn: (conn: InstanceType<typeof Client>) => Promise<T>,
): Promise<T> {
  return connectSsh(sshPort).then(async (conn) => {
    try {
      return await fn(conn);
    } finally {
      conn.end();
    }
  });
}

export async function execRemote(
  sshPort: number,
  command: string,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  const timeoutSeconds = opts.timeoutSeconds ?? 120;
  const maxOutput = opts.maxOutput ?? config.maxToolOutputChars;
  const cwd = opts.cwd ?? '/home/agent/workspace';
  const wrapped = `cd ${shellQuote(cwd)} 2>/dev/null || cd /home/agent; timeout --kill-after=5 ${
    Math.max(1, Math.round(timeoutSeconds))
  } bash -lc ${shellQuote(command)}`;
  const started = Date.now();

  return withConnection(sshPort, (conn) =>
    new Promise<ExecResult>((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let code: number | null = null;
      let settled = false;
      let aborted = false;
      let hardTimedOut = false;
      let exitGrace: NodeJS.Timeout | null = null;
      let hardTimer: NodeJS.Timeout | null = null;
      let streamRef: ClientChannel | null = null;
      let onAbort: (() => void) | null = null;

      const cleanup = () => {
        if (exitGrace) clearTimeout(exitGrace);
        if (hardTimer) clearTimeout(hardTimer);
        if (opts.signal && onAbort) {
          opts.signal.removeEventListener('abort', onAbort);
        }
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) {
          reject(err);
          return;
        }
        resolve({
          stdout: truncate(stdout, maxOutput),
          stderr: truncate(stderr, maxOutput),
          code,
          timedOut: hardTimedOut || code === 124 || code === 137,
          aborted,
          durationMs: Date.now() - started,
          command,
        });
      };

      if (opts.signal?.aborted) {
        aborted = true;
        finish();
        return;
      }
      if (opts.signal) {
        onAbort = () => {
          aborted = true;
          code = null;
          try {
            streamRef?.close();
          } catch {
            /* ignore */
          }
          finish();
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      conn.exec(wrapped, { env: opts.env }, (err, stream) => {
        if (err) {
          finish(err);
          return;
        }
        streamRef = stream;
        if (settled) {
          try {
            stream.close();
          } catch {
            /* ignore */
          }
          return;
        }
        stream.on('data', (data: Buffer) => {
          if (stdout.length < MAX_BUFFER) stdout += data.toString('utf8');
        });
        stream.stderr.on('data', (data: Buffer) => {
          if (stderr.length < MAX_BUFFER / 2) stderr += data.toString('utf8');
        });
        stream.on('exit', (exitCode: number | null) => {
          code = exitCode;
          if (settled || exitGrace) return;
          // The command has exited, but a detached background child can keep
          // the SSH channel open forever. Give output a moment to flush, then
          // close the channel ourselves.
          exitGrace = setTimeout(() => {
            try {
              stream.close();
            } catch {
              /* ignore */
            }
            finish();
          }, 750);
          exitGrace.unref();
        });
        stream.on('close', () => finish());
        stream.on('error', (streamErr: Error) => finish(streamErr));

        // Backstop for a shell that never exits (e.g. a command waiting on a
        // background job despite the timeout wrapper).
        hardTimer = setTimeout(
          () => {
            hardTimedOut = true;
            code = 124;
            try {
              stream.close();
            } catch {
              /* ignore */
            }
            finish();
          },
          (Math.max(1, Math.round(timeoutSeconds)) + 15) * 1000,
        );
        hardTimer.unref();
      });
    }),
  ).catch((err) => {
    throw new Error(`SSH exec failed: ${err instanceof Error ? err.message : String(err)}`);
  });
}

function sftp(conn: InstanceType<typeof Client>): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
  });
}

const MODE_TYPE = 0o170000;

type RemoteEntry = {
  filename: string;
  longname: string;
  attrs: { mode: number; size: number; mtime: number };
};

type RemoteAttrs = { mode: number; size: number; mtime: number };

export async function listDirectory(sshPort: number, dir: string): Promise<FileEntry[]> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    const entries = await new Promise<RemoteEntry[]>((resolve, reject) => {
      client.readdir(dir, (err, list) => (err ? reject(err) : resolve(list as RemoteEntry[])));
    }).catch((err: Error) => {
      throw new Error(`Cannot list ${dir}: ${err.message}`);
    });
    return entries
      .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
      .map((entry) => {
        const typeBits = (entry.attrs.mode ?? 0) & MODE_TYPE;
        const type: FileEntry['type'] =
          typeBits === 0o040000
            ? 'directory'
            : typeBits === 0o120000
              ? 'symlink'
              : typeBits === 0o100000
                ? 'file'
                : 'other';
        return {
          name: entry.filename,
          path: path.posix.join(dir, entry.filename),
          type,
          size: Number(entry.attrs.size ?? 0),
          mtime: Number(entry.attrs.mtime ?? 0) * 1000,
          mode: Number(entry.attrs.mode ?? 0),
        };
      })
      .sort((a, b) => {
        if (a.type === 'directory' && b.type !== 'directory') return -1;
        if (b.type === 'directory' && a.type !== 'directory') return 1;
        return a.name.localeCompare(b.name);
      });
  });
}

export async function statPath(
  sshPort: number,
  remotePath: string,
): Promise<{ type: FileEntry['type']; size: number; mtime: number }> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    const attrs = await new Promise<RemoteAttrs>((resolve, reject) => {
      client.stat(remotePath, (err, stats) =>
        err
          ? reject(new Error(`Cannot stat ${remotePath}: ${err.message}`))
          : resolve(stats as RemoteAttrs),
      );
    });
    const typeBits = attrs.mode & MODE_TYPE;
    const type: FileEntry['type'] =
      typeBits === 0o040000
        ? 'directory'
        : typeBits === 0o120000
          ? 'symlink'
          : typeBits === 0o100000
            ? 'file'
            : 'other';
    return { type, size: attrs.size, mtime: attrs.mtime * 1000 };
  });
}

export async function readFile(
  sshPort: number,
  remotePath: string,
  maxBytes = 2_000_000,
): Promise<Buffer> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    return new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const stream = client.createReadStream(remotePath, { start: 0 });
      stream.on('data', (chunk: Buffer) => {
        if (total >= maxBytes) return;
        const rest = maxBytes - total;
        chunks.push(chunk.length > rest ? chunk.subarray(0, rest) : chunk);
        total += Math.min(chunk.length, rest);
        if (total >= maxBytes) {
          stream.destroy();
          resolve(Buffer.concat(chunks));
        }
      });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', (err: Error) =>
        reject(new Error(`Cannot read ${remotePath}: ${err.message}`)),
      );
    });
  });
}

export async function writeFiles(
  sshPort: number,
  files: { path: string; content: Buffer | string }[],
): Promise<void> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    for (const file of files) {
      await mkdirp(client, path.posix.dirname(file.path));
      await new Promise<void>((resolve, reject) => {
        client.writeFile(file.path, file.content, (err) =>
          err ? reject(new Error(`Cannot write ${file.path}: ${err.message}`)) : resolve(),
        );
      });
    }
  });
}

export async function writeFile(
  sshPort: number,
  remotePath: string,
  content: Buffer | string,
): Promise<void> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    await mkdirp(client, path.posix.dirname(remotePath));
    await new Promise<void>((resolve, reject) => {
      client.writeFile(remotePath, content, (err) =>
        err ? reject(new Error(`Cannot write ${remotePath}: ${err.message}`)) : resolve(),
      );
    });
  });
}

export async function mkdirp(client: SFTPWrapper, dir: string): Promise<void> {
  const parts = dir.split('/').filter(Boolean);
  let current = dir.startsWith('/') ? '/' : '';
  for (const part of parts) {
    current = current === '/' ? `/${part}` : path.posix.join(current, part);
    await new Promise<void>((resolve) => {
      // EEXIST is expected for intermediate directories; a later write
      // surfaces any real permission problem.
      client.mkdir(current, () => resolve());
    });
  }
}

export async function mkdirRemote(sshPort: number, dir: string): Promise<void> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    await mkdirp(client, dir);
  });
}

export async function renameRemote(
  sshPort: number,
  from: string,
  to: string,
): Promise<void> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    await new Promise<void>((resolve, reject) => {
      client.rename(from, to, (err) =>
        err ? reject(new Error(`Cannot rename: ${err.message}`)) : resolve(),
      );
    });
  });
}

export async function deleteRemote(
  sshPort: number,
  remotePath: string,
  recursive = false,
): Promise<void> {
  const flag = recursive ? '-rf' : '-f';
  const result = await execRemote(sshPort, `rm ${flag} -- ${shellQuote(remotePath)}`, {
    timeoutSeconds: 30,
  });
  if (result.code !== 0) throw new Error(result.stderr || `rm exited with ${result.code}`);
}

/** Stream a remote file for HTTP download. */
export async function openRemoteReadStream(
  sshPort: number,
  remotePath: string,
): Promise<{ stream: NodeJS.ReadableStream; close: () => void }> {
  const conn = await connectSsh(sshPort);
  const client = await sftp(conn);
  const stream = client.createReadStream(remotePath);
  return {
    stream,
    close: () => {
      try {
        stream.destroy();
      } catch {
        /* ignore */
      }
      conn.end();
    },
  };
}

/** Copy a remote file into local disk (used for artifacts). */
export async function downloadFile(
  sshPort: number,
  remotePath: string,
  localPath: string,
): Promise<number> {
  return withConnection(sshPort, async (conn) => {
    const client = await sftp(conn);
    const result = await new Promise<number>((resolve, reject) => {
      client.fastGet(remotePath, localPath, (err?: Error | null, stats?: { size?: number } | null) =>
        err
          ? reject(new Error(`Cannot download ${remotePath}: ${err.message}`))
          : resolve(Number(stats?.size ?? 0)),
      );
    });
    return result;
  });
}

export interface ShellSession {
  conn: InstanceType<typeof Client>;
  stream: ClientChannel;
  close: () => void;
}

export async function openShell(
  sshPort: number,
  cols: number,
  rows: number,
): Promise<ShellSession> {
  const conn = await connectSsh(sshPort);
  return new Promise<ShellSession>((resolve, reject) => {
    conn.shell(
      { term: 'xterm-256color', cols, rows },
      (err, stream) => {
        if (err) {
          conn.end();
          reject(err);
          return;
        }
        resolve({
          conn,
          stream,
          close: () => {
            try {
              stream.end('exit\n');
            } catch {
              /* ignore */
            }
            conn.end();
          },
        });
      },
    );
  });
}
