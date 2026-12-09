import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { paths } from '../config.js';
import {
  addArtifact,
  deleteArtifact,
  getArtifact,
  getArtifactVersionDiskPaths,
  getArtifactVersionFile,
  getThread,
  listArtifactVersions,
  listArtifacts,
} from '../db.js';
import { broadcast } from '../events.js';
import { errorMessage, mimeFor, newId, safeFilename } from '../util.js';
import { vm } from '../vm/manager.js';
import { downloadFile, statPath } from '../vm/ssh.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

export async function artifactRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/artifacts', async (req) => {
    const { threadId } = req.query as { threadId?: string };
    return listArtifacts(threadId);
  });

  app.post('/api/threads/:id/artifacts/from-vm', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { path?: string; name?: string; description?: string };
    if (!body.path) throw httpError(400, 'path is required');
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    let running;
    try {
      running = await vm.ensureRunning(id);
    } catch (err) {
      throw httpError(503, errorMessage(err));
    }
    if (!running.sshPort) throw httpError(503, 'VM is not reachable');
    const remotePath = path.posix.isAbsolute(body.path)
      ? path.posix.normalize(body.path)
      : path.posix.join(running.workdir, body.path);
    const stat = await statPath(running.sshPort, remotePath).catch((err) => {
      throw httpError(404, errorMessage(err));
    });
    if (stat.type !== 'file') throw httpError(400, 'Only regular files can become artifacts');
    const name = safeFilename(body.name?.trim() || path.posix.basename(remotePath));
    const dir = paths.artifactDir(id);
    await fsp.mkdir(dir, { recursive: true });
    const diskPath = path.join(dir, `${newId()}-${name}`);
    const size = await downloadFile(running.sshPort, remotePath, diskPath);
    const artifact = addArtifact({
      threadId: id,
      name,
      description: body.description?.trim() ?? '',
      mime: mimeFor(name),
      size: size || stat.size,
      diskPath,
    });
    broadcast({ type: 'thread.updated', threadId: id });
    return artifact;
  });

  app.put('/api/threads/:id/artifacts/upload', async (req) => {
    const { id } = req.params as { id: string };
    const { name: rawName, description } = req.query as { name?: string; description?: string };
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    const body = req.body;
    if (!Buffer.isBuffer(body) && typeof body !== 'string') {
      throw httpError(400, 'Expected binary content');
    }
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const name = safeFilename(rawName?.trim() || 'upload.bin');
    const dir = paths.artifactDir(id);
    await fsp.mkdir(dir, { recursive: true });
    const diskPath = path.join(dir, `${newId()}-${name}`);
    await fsp.writeFile(diskPath, buffer);
    const artifact = addArtifact({
      threadId: id,
      name,
      description: description?.trim() || '',
      mime: mimeFor(name),
      size: buffer.length,
      diskPath,
    });
    broadcast({ type: 'thread.updated', threadId: id });
    return artifact;
  });

  app.get('/api/artifacts/:id/raw', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { download, version } = req.query as { download?: string; version?: string };
    const artifact = getArtifact(id);
    if (!artifact) throw httpError(404, 'Artifact not found');
    const selectedVersion = version === undefined ? artifact.version : Number(version);
    if (!Number.isInteger(selectedVersion) || selectedVersion < 1) {
      throw httpError(400, 'version must be a positive integer');
    }
    const file = getArtifactVersionFile(id, selectedVersion);
    if (!file || !fs.existsSync(file.diskPath)) {
      throw httpError(404, 'Artifact version is missing');
    }
    reply
      .header('Content-Type', file.mime)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, max-age=60')
      .header(
        'Content-Disposition',
        `${download ? 'attachment' : 'inline'}; filename="${artifact.name.replace(/["\\\r\n]/g, '_')}"`,
      );

    if (file.mime === 'text/html') {
      // HTML artifacts are interactive, but must not run with access to the app
      // origin, cookies, storage, or API. The sandbox makes the document an
      // opaque origin even when opened directly; the iframe adds another layer.
      reply.header(
        'Content-Security-Policy',
        [
          "default-src 'none'",
          "img-src data: blob: https:",
          "media-src data: blob: https:",
          "font-src data: https:",
          "style-src 'unsafe-inline' https:",
          "script-src 'unsafe-inline' https:",
          "connect-src 'none'",
          "form-action 'none'",
          "base-uri 'none'",
          "frame-ancestors 'self'",
          'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads',
        ].join('; '),
      );
    }

    return reply.send(fs.createReadStream(file.diskPath));
  });

  app.get('/api/artifacts/:id/versions', async (req) => {
    const { id } = req.params as { id: string };
    if (!getArtifact(id)) throw httpError(404, 'Artifact not found');
    return listArtifactVersions(id);
  });

  app.delete('/api/artifacts/:id', async (req) => {
    const { id } = req.params as { id: string };
    const diskPaths = getArtifactVersionDiskPaths(id);
    const artifact = deleteArtifact(id);
    if (!artifact) throw httpError(404, 'Artifact not found');
    await Promise.all(diskPaths.map((diskPath) => fsp.rm(diskPath, { force: true })));
    broadcast({ type: 'thread.updated', threadId: artifact.threadId });
    return { ok: true };
  });
}
