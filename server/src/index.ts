import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import { config, paths } from './config.js';
import { db } from './db.js';
import { initAgent } from './agent.js';
import { subscribe } from './events.js';
import {
  createGuestfwdBridge,
  startGuestProxy,
  type GuestProxyHandle,
} from './guest-proxy.js';
import { attachPortalWebSockets, registerPortalProxy } from './portal-proxy.js';
import {
  resetGitHubDeviceFlows,
  startGitHubRefreshLoop,
  stopGitHubRefreshLoop,
} from './github.js';
import { artifactRoutes } from './routes/artifacts.js';
import { fileRoutes } from './routes/files.js';
import { githubRoutes } from './routes/github.js';
import { portalRoutes } from './routes/portals.js';
import { secretRoutes } from './routes/secrets.js';
import { settingsRoutes } from './routes/settings.js';
import { statsRoutes } from './routes/stats.js';
import { terminalRoutes } from './routes/terminal.js';
import { threadRoutes } from './routes/threads.js';
import { startSecretsBroker, type SecretsBrokerHandle } from './secrets.js';
import { initSecretStore } from './store.js';
import { newTraceId, withTrace } from './trace.js';
import { vm } from './vm/manager.js';

async function main(): Promise<void> {
  const secretStore = await initSecretStore();
  startGitHubRefreshLoop();

  let guestProxy: GuestProxyHandle | null = null;
  let secretsBroker: SecretsBrokerHandle | null = null;
  if (config.secrets.enabled) {
    secretsBroker = await startSecretsBroker({ port: config.secrets.port });
    const bridge = await createGuestfwdBridge(secretsBroker.port);
    vm.setSecretsBroker(secretsBroker.port, bridge);
    console.log(
      `[secrets] broker on 127.0.0.1:${secretsBroker.port} ` +
        `(guest endpoint ${config.secrets.guestHost}:${config.secrets.guestPort})`,
    );
  } else {
    console.warn('[secrets] broker disabled — VMs cannot fetch host-managed secrets');
  }

  if (config.guestProxy.enabled) {
    guestProxy = await startGuestProxy({
      port: config.guestProxy.port,
      allowedPorts: config.guestProxy.allowedPorts,
      allowHosts: config.guestProxy.allowHosts,
      allowPrivate: config.guestProxy.allowPrivate,
    });
    const bridge = await createGuestfwdBridge(guestProxy.port);
    vm.setGuestProxy(guestProxy.port, bridge);
    console.log(
      `[guest-proxy] egress proxy on 127.0.0.1:${guestProxy.port} ` +
        `(guest endpoint ${config.guestProxy.guestHost}:${config.guestProxy.guestPort}, ` +
        `ports ${config.guestProxy.allowedPorts.join('/')})`,
    );
  } else {
    console.warn(
      '[guest-proxy] DISABLED — guest VMs will have unrestricted slirp networking ' +
        'and can reach host services. Do not use this mode unless you understand the risk.',
    );
  }
  await vm.init();
  initAgent();

  const app = Fastify({
    logger: {
      level: process.env.LOG_LEVEL ?? 'info',
      redact: {
        paths: [
          'req.headers.authorization',
          'req.headers["x-vault-token"]',
          'req.headers.cookie',
          'res.headers["set-cookie"]',
        ],
        censor: '[redacted]',
      },
    },
    genReqId: () => newTraceId(),
    bodyLimit: 100 * 1024 * 1024,
    ...(config.tls ? { https: config.tls } : {}),
  });

  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });

  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );

  await app.register(fastifyWebsocket, {
    options: { maxPayload: 4 * 1024 * 1024 },
  });

  app.get('/api/health', async (req) =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const secrets = await secretStore.health();
      return {
        ok: true,
        ...vm.baseStatus(),
        guestProxy: Boolean(guestProxy),
        restrictedEgress: config.guestProxy.enabled,
        secrets: Boolean(secretsBroker),
        secretsBackend: secretStore.kind,
        secretsReady: secrets.ok,
        threads: (db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number }).n,
        version: '0.1.0',
      };
    }),
  );

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const close = subscribe(reply.raw);
    req.raw.on('close', close);
  });

  registerPortalProxy(app);

  await app.register(threadRoutes);
  await app.register(fileRoutes);
  await app.register(artifactRoutes);
  await app.register(portalRoutes);
  await app.register(secretRoutes);
  await app.register(githubRoutes);
  await app.register(settingsRoutes);
  await app.register(statsRoutes);
  await app.register(terminalRoutes);

  if (fs.existsSync(paths.webDist)) {
    await app.register(fastifyStatic, {
      root: paths.webDist,
      wildcard: true,
      maxAge: '1h',
      setHeaders(res, filePath) {
        if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      reply.code(404).send({ error: `Not found: ${req.method} ${req.url}` });
      return;
    }
    const index = path.join(paths.webDist, 'index.html');
    if (fs.existsSync(index)) {
      reply.header('Cache-Control', 'no-cache').type('text/html').send(fs.createReadStream(index));
    } else {
      reply
        .code(404)
        .type('text/plain')
        .send('Web UI has not been built. Run `pnpm build` or use `pnpm dev` (Vite on :5173).');
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;
    if (statusCode >= 500) req.log.error(err);
    else req.log.debug(err.message);
    reply.code(statusCode).send({ error: err.message || 'Internal server error' });
  });

  await app.listen({ host: config.host, port: config.port });
  attachPortalWebSockets(app.server);
  vm.startIdleMonitor();

  const defaultPort =
    (config.portalScheme === 'http' && config.publicPort === 80) ||
    (config.portalScheme === 'https' && config.publicPort === 443);
  const suffix = defaultPort ? '' : `:${config.publicPort}`;
  console.log('');
  console.log(`  Ampclone ready`);
  console.log(`  App:     ${config.portalScheme}://localhost${suffix}`);
  console.log(
    `  Portals: ${config.portalScheme}://<thread>-<port>.${config.portalDomain}${suffix}`,
  );
  console.log(`  Data:    ${config.dataDir}`);
  console.log('');

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`\n[app] ${signal} received, shutting down…`);
    const force = setTimeout(() => {
      console.error('[app] shutdown timed out, exiting');
      process.exit(1);
    }, 90_000);
    force.unref();
    try {
      await app.close();
      await vm.shutdownAll();
      stopGitHubRefreshLoop();
      resetGitHubDeviceFlows();
      await guestProxy?.close();
      await secretsBroker?.close();
      await secretStore.close();
      db.close();
      console.log('[app] bye');
      process.exit(0);
    } catch (err) {
      console.error('[app] shutdown error', err);
      process.exit(1);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
