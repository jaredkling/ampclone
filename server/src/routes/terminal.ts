import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import { getThread } from '../db.js';
import { errorMessage } from '../util.js';
import { vm } from '../vm/manager.js';
import { openShell, type ShellSession } from '../vm/ssh.js';

function send(socket: WebSocket, payload: Record<string, unknown>): void {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
}

export async function terminalRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/threads/:id/terminal', { websocket: true }, (socket, req) => {
    const { id } = req.params as { id: string };
    let session: ShellSession | null = null;
    let closed = false;

    send(socket, { type: 'status', state: 'connecting', message: 'Waking VM…' });

    const connect = async () => {
      try {
        const thread = getThread(id);
        if (!thread) throw new Error('Thread not found');
        await vm.ensureRunning(id);
        const running = getThread(id);
        if (!running?.sshPort) throw new Error('VM is not reachable');
        send(socket, { type: 'status', state: 'connecting', message: 'Opening shell…' });
        session = await openShell(running.sshPort, 120, 30);
        if (closed) {
          session.close();
          return;
        }
        vm.touch(id);
        send(socket, { type: 'status', state: 'connected', message: 'Connected' });
        session.stream.on('data', (data: Buffer) => {
          send(socket, { type: 'data', data: data.toString('utf8') });
        });
        session.stream.stderr.on('data', (data: Buffer) => {
          send(socket, { type: 'data', data: data.toString('utf8') });
        });
        session.stream.on('close', () => {
          send(socket, { type: 'status', state: 'closed', message: 'Shell closed' });
          if (socket.readyState === socket.OPEN) socket.close();
        });
        session.stream.on('error', () => {
          if (socket.readyState === socket.OPEN) socket.close();
        });
      } catch (err) {
        send(socket, { type: 'status', state: 'error', message: errorMessage(err) });
        if (socket.readyState === socket.OPEN) socket.close();
      }
    };

    socket.on('message', (raw) => {
      let message: { type?: string; data?: string; cols?: number; rows?: number };
      try {
        message = JSON.parse(raw.toString()) as typeof message;
      } catch {
        return;
      }
      if (message.type === 'input' && typeof message.data === 'string' && session) {
        session.stream.write(message.data);
        vm.touch(id);
      } else if (
        message.type === 'resize' &&
        session &&
        typeof message.cols === 'number' &&
        typeof message.rows === 'number'
      ) {
        try {
          session.stream.setWindow(
            Math.max(20, Math.min(500, Math.round(message.cols))),
            Math.max(5, Math.min(200, Math.round(message.rows))),
            0,
            0,
          );
        } catch {
          /* ignore */
        }
      }
    });

    socket.on('close', () => {
      closed = true;
      session?.close();
      session = null;
    });
    socket.on('error', () => {
      closed = true;
      session?.close();
      session = null;
    });

    void connect();
  });
}
