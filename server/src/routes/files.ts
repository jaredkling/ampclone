import path from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Thread } from '@klamp/shared';
import { getThread } from '../db.js';
import { errorMessage, isTextMime, mimeFor } from '../util.js';
import { vm } from '../vm/manager.js';
import {
  deleteRemote,
  listDirectory,
  mkdirRemote,
  openRemoteReadStream,
  readFile,
  renameRemote,
  statPath,
  writeFile,
} from '../vm/ssh.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

async function runningThread(id: string): Promise<Thread> {
  const thread = getThread(id);
  if (!thread) throw httpError(404, 'Thread not found');
  try {
    return await vm.ensureRunning(id);
  } catch (err) {
    throw httpError(503, errorMessage(err));
  }
}

function resolvePath(thread: Thread, raw: string | undefined): string {
  const input = raw && raw.length > 0 ? raw : thread.workdir;
  return path.posix.isAbsolute(input)
    ? path.posix.normalize(input)
    : path.posix.normalize(path.posix.join(thread.workdir, input));
}

function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const safe = filename.replace(/["\\\r\n]/g, '_');
  return `${kind}; filename="${safe}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export async function fileRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/threads/:id/files', async (req) => {
    const { id } = req.params as { id: string };
    const { path: rawPath } = req.query as { path?: string };
    const thread = await runningThread(id);
    const target = resolvePath(thread, rawPath);
    const sshPort = thread.sshPort;
    if (!sshPort) throw httpError(503, 'VM is not reachable');
    try {
      const entries = await listDirectory(sshPort, target);
      return { path: target, entries };
    } catch (err) {
      throw httpError(400, errorMessage(err));
    }
  });

  app.get('/api/threads/:id/stat', async (req) => {
    const { id } = req.params as { id: string };
    const { path: rawPath } = req.query as { path?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    try {
      return await statPath(thread.sshPort, resolvePath(thread, rawPath));
    } catch (err) {
      throw httpError(400, errorMessage(err));
    }
  });

  app.get('/api/threads/:id/file', async (req, reply: FastifyReply) => {
    const { id } = req.params as { id: string };
    const { path: rawPath, download } = req.query as { path?: string; download?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    const target = resolvePath(thread, rawPath);
    const stat = await statPath(thread.sshPort, target).catch((err) => {
      throw httpError(404, errorMessage(err));
    });
    if (stat.type === 'directory') throw httpError(400, 'Path is a directory');
    const mime = mimeFor(target);
    const inline = !download && (isTextMime(mime) || mime.startsWith('image/') || mime === 'application/pdf');

    const { stream, close } = await openRemoteReadStream(thread.sshPort, target);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      close();
    };
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': String(stat.size),
      'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', path.posix.basename(target)),
      'Cache-Control': 'no-store',
    });
    reply.raw.on('close', cleanup);
    stream.on('error', () => {
      reply.raw.destroy();
      cleanup();
    });
    stream.on('end', cleanup);
    stream.pipe(reply.raw);
  });

  app.get('/api/threads/:id/file-text', async (req) => {
    const { id } = req.params as { id: string };
    const { path: rawPath } = req.query as { path?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    const target = resolvePath(thread, rawPath);
    const stat = await statPath(thread.sshPort, target).catch((err) => {
      throw httpError(404, errorMessage(err));
    });
    if (stat.type !== 'file') throw httpError(400, 'Not a file');
    if (stat.size > 2_000_000) {
      throw httpError(413, `File is too large to edit in the browser (${stat.size} bytes)`);
    }
    const buffer = await readFile(thread.sshPort, target, 2_000_000);
    return { content: buffer.toString('utf8'), size: stat.size, mtime: stat.mtime };
  });

  app.put('/api/threads/:id/file', async (req) => {
    const { id } = req.params as { id: string };
    const { path: rawPath } = req.query as { path?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    if (rawPath === undefined) throw httpError(400, 'path is required');
    const target = resolvePath(thread, rawPath);
    const body = req.body;
    if (typeof body !== 'string' && !Buffer.isBuffer(body)) {
      throw httpError(400, 'Expected a text or octet-stream body');
    }
    await writeFile(thread.sshPort, target, body);
    vm.touch(id);
    return { ok: true, path: target, size: Buffer.byteLength(body) };
  });

  app.delete('/api/threads/:id/file', async (req) => {
    const { id } = req.params as { id: string };
    const { path: rawPath, recursive } = req.query as { path?: string; recursive?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    if (!rawPath) throw httpError(400, 'path is required');
    const target = resolvePath(thread, rawPath);
    await deleteRemote(thread.sshPort, target, recursive === '1');
    vm.touch(id);
    return { ok: true };
  });

  app.post('/api/threads/:id/mkdir', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    if (!body.path) throw httpError(400, 'path is required');
    const target = resolvePath(thread, body.path);
    await mkdirRemote(thread.sshPort, target);
    return { ok: true, path: target };
  });

  app.post('/api/threads/:id/rename', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { from?: string; to?: string };
    const thread = await runningThread(id);
    if (!thread.sshPort) throw httpError(503, 'VM is not reachable');
    if (!body.from || !body.to) throw httpError(400, 'from and to are required');
    await renameRemote(thread.sshPort, resolvePath(thread, body.from), resolvePath(thread, body.to));
    return { ok: true };
  });
}
