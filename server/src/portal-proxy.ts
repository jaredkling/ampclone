import http from 'node:http';
import net from 'node:net';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import type { Portal, Thread } from '@klamp/shared';
import { config } from './config.js';
import { getPortalByHost, getThread } from './db.js';
import { vm } from './vm/manager.js';

function hostnameOf(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  const withoutPort = hostHeader.replace(/:\d+$/, '').toLowerCase().replace(/\.$/, '');
  if (!withoutPort.endsWith(`.${config.portalDomain.toLowerCase()}`)) return null;
  return withoutPort;
}

function lookup(hostHeader: string | undefined): Portal | null {
  const hostname = hostnameOf(hostHeader);
  if (!hostname) return null;
  return getPortalByHost(hostname);
}

function interstitial(portal: Portal, thread: Thread | null): string {
  const state = thread?.vmState ?? 'unknown';
  const waking = ['suspended', 'stopped', 'starting', 'provisioning', 'suspending'].includes(state);
  const title = waking ? 'Waking VM…' : thread?.vmError ? 'VM failed to start' : 'Portal unavailable';
  const detail = thread?.vmError
    ? thread.vmError
    : waking
      ? `The VM for this portal is ${state}. This page refreshes automatically.`
      : `Nothing is responding on port ${portal.port} inside the VM yet.`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${waking ? '<meta http-equiv="refresh" content="2">' : ''}
<title>${title}</title>
<style>body{background:#0b0c0e;color:#e7e9ea;font:15px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;display:grid;place-items:center;height:100vh;margin:0}
.card{max-width:520px;padding:32px;border:1px solid #24282d;background:#131518;border-radius:14px}
h1{font-size:18px;margin:0 0 10px}p{color:#9aa1a9;margin:0 0 8px}code{color:#ffa26b}</style></head>
<body><div class="card"><h1>${title}</h1><p>${detail}</p><p>Portal <code>${portal.url}</code> → VM port <code>${portal.port}</code></p></div></body></html>`;
}

function wakeIfNeeded(portal: Portal): Thread | null {
  const thread = getThread(portal.threadId);
  vm.touch(portal.threadId);
  if (thread && thread.vmState !== 'running') {
    void vm.ensureRunning(portal.threadId).catch((err) => {
      console.warn(`[portal ${portal.host}] wake failed: ${String(err)}`);
    });
  }
  return thread;
}

function proxyHttp(req: IncomingMessage, res: ServerResponse, portal: Portal): void {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  headers['x-forwarded-host'] = req.headers.host;
  headers['x-forwarded-proto'] = config.portalScheme;
  headers['x-forwarded-for'] = req.socket.remoteAddress ?? '';
  delete headers['connection'];
  delete headers['keep-alive'];

  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: portal.hostPort,
      method: req.method,
      path: req.url,
      headers,
      timeout: 120_000,
    },
    (upstreamRes) => {
      const responseHeaders: Record<string, string | string[] | undefined> = {
        ...upstreamRes.headers,
      };
      delete responseHeaders['transfer-encoding'];
      delete responseHeaders['connection'];
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstream.on('timeout', () => upstream.destroy(new Error('upstream timed out')));
  upstream.on('error', (err) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
       <title>Portal unavailable</title><style>body{background:#0b0c0e;color:#e7e9ea;font:15px/1.5 ui-sans-serif,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0}
       .card{max-width:520px;padding:32px;border:1px solid #24282d;background:#131518;border-radius:14px}h1{font-size:18px;margin:0 0 10px}p{color:#9aa1a9;margin:0 0 8px}code{color:#ffa26b}</style></head>
       <body><div class="card"><h1>Nothing is listening on port ${portal.port}</h1>
       <p>The VM is running, but no server responded. Start your app (bind 0.0.0.0) and refresh.</p>
       <p><code>${err.message}</code></p></div></body></html>`,
    );
  });
  req.pipe(upstream);
  res.on('close', () => upstream.destroy());
}

export function registerPortalProxy(app: FastifyInstance): void {
  app.addHook('onRequest', async (req, reply) => {
    const portal = lookup(req.headers.host);
    if (!portal) return;
    const thread = wakeIfNeeded(portal);
    if (!thread || thread.vmState !== 'running') {
      reply.hijack();
      reply.raw.writeHead(503, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Retry-After': '2',
      });
      reply.raw.end(interstitial(portal, thread));
      return;
    }
    reply.hijack();
    proxyHttp(req.raw, reply.raw, portal);
  });
}

/** Take over HTTP upgrade requests for portal hosts, delegating others to Fastify/ws. */
export function attachPortalWebSockets(server: http.Server): void {
  const existing = server.listeners('upgrade').slice();
  server.removeAllListeners('upgrade');
  server.on('upgrade', (req, socket, head) => {
    const portal = lookup(req.headers.host);
    if (!portal) {
      for (const listener of existing) {
        (listener as (req: IncomingMessage, socket: net.Socket, head: Buffer) => void).call(
          server,
          req,
          socket as net.Socket,
          head,
        );
      }
      return;
    }
    const thread = wakeIfNeeded(portal);
    if (!thread || thread.vmState !== 'running') {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    proxyUpgrade(req, socket as net.Socket, head, portal);
  });
}

function proxyUpgrade(
  req: IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  portal: Portal,
): void {
  const upstream = net.connect(portal.hostPort, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    const raw = req.rawHeaders;
    for (let i = 0; i < raw.length; i += 2) {
      const key = raw[i];
      const value = raw[i + 1];
      if (!key || value === undefined) continue;
      lines.push(`${key}: ${value}`);
    }
    lines.push(`x-forwarded-host: ${req.headers.host ?? ''}`);
    lines.push(`x-forwarded-proto: ${config.portalScheme}`);
    upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
}
