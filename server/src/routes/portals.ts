import type { FastifyInstance } from 'fastify';
import type { Portal } from '@klamp/shared';
import { config } from '../config.js';
import {
  addPortal,
  deletePortal,
  getPortal,
  getThread,
  listPortals,
} from '../db.js';
import { broadcast } from '../events.js';
import { detectListeningPorts } from '../tools.js';
import { errorMessage } from '../util.js';
import { vm } from '../vm/manager.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

export async function portalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/threads/:id/portals', async (req) => {
    const { id } = req.params as { id: string };
    return listPortals(id);
  });

  app.post('/api/threads/:id/portals', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { port?: number; name?: string };
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw httpError(400, 'port must be an integer from 1 to 65535');
    }
    const existing = getPortal(id, port);
    if (existing) return existing;
    const hostPort = await vm.allocateHostPort();
    let portal: Portal;
    try {
      portal = addPortal({
        threadId: id,
        port,
        hostPort,
        name: body.name?.trim() || `Port ${port}`,
        host: `${thread.slug}-${port}.${config.portalDomain}`,
      });
    } finally {
      vm.releaseHostPort(hostPort);
    }
    try {
      await vm.ensureRunning(id);
      await vm.addForward(getThread(id)!, portal);
    } catch {
      /* portal will get its forward when the VM next starts */
    }
    vm.touch(id);
    broadcast({ type: 'portal.updated', threadId: id });
    return portal;
  });

  app.delete('/api/threads/:id/portals/:portalId', async (req) => {
    const { id, portalId } = req.params as { id: string; portalId: string };
    const thread = getThread(id);
    const portal = listPortals(id).find((p) => p.id === portalId);
    if (!thread || !portal) throw httpError(404, 'Portal not found');
    await vm.removeForward(thread, portal);
    deletePortal(portalId);
    broadcast({ type: 'portal.updated', threadId: id });
    return { ok: true };
  });

  app.get('/api/threads/:id/ports', async (req) => {
    const { id } = req.params as { id: string };
    try {
      const thread = await vm.ensureRunning(id);
      if (!thread.sshPort) return { ports: [] };
      const ports = await detectListeningPorts(thread.sshPort, thread.workdir);
      return { ports };
    } catch (err) {
      throw httpError(503, errorMessage(err));
    }
  });
}
