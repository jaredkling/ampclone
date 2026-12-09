import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import {
  OpenBaoStore,
  type OpenBaoUsage,
  type OpenBaoUsageEntry,
} from '../../server/src/openbao.ts';

type FakeSecret = {
  value: string;
  description: string;
  created: string;
  updated: string;
};

type FakeGuest = {
  accessor: string;
  threadId: string;
  revoked: boolean;
};

const APP_TOKEN = 'test-app-token';

function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  const payload = body === undefined ? '' : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function startFakeOpenBao(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const secrets = new Map<string, FakeSecret>();
  const guests = new Map<string, FakeGuest>();
  let guestCounter = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid');
      const token = String(req.headers['x-vault-token'] ?? '');
      const guest = guests.get(token);
      const isApp = token === APP_TOKEN;
      const isGuest = Boolean(guest && !guest.revoked);
      const path = url.pathname;

      // Token auth method.
      if (path === '/v1/auth/token/create/ampclone-guest' && req.method === 'POST') {
        if (!isApp) return send(res, 403, { errors: ['permission denied'] });
        const body = await readBody(req);
        const meta = (body.meta ?? {}) as Record<string, unknown>;
        const threadId = String(meta.thread_id ?? '');
        if (!threadId) return send(res, 400, { errors: ['thread_id required'] });
        guestCounter += 1;
        const clientToken = `guest-${guestCounter}`;
        const accessor = `accessor-${guestCounter}`;
        guests.set(clientToken, { accessor, threadId, revoked: false });
        return send(res, 200, {
          auth: { client_token: clientToken, accessor, lease_duration: 86_400 },
        });
      }

      if (path === '/v1/auth/token/lookup-self' && req.method === 'GET') {
        if (isApp) {
          return send(res, 200, {
            data: { policies: ['ampclone-app', 'default'], ttl: 36_000, renewable: true },
          });
        }
        if (!isGuest || !guest) return send(res, 403, { errors: ['permission denied'] });
        return send(res, 200, {
          data: {
            policies: ['ampclone-guest', 'default'],
            ttl: 86_400,
            period: 86_400,
            renewable: true,
            accessor: guest.accessor,
            meta: { thread_id: guest.threadId },
          },
        });
      }

      if (path === '/v1/auth/token/renew-self' && req.method === 'POST') {
        if (!isApp && !isGuest) return send(res, 403, { errors: ['permission denied'] });
        return send(res, 200, { auth: { lease_duration: 86_400 } });
      }

      if (path === '/v1/auth/token/revoke-accessor' && req.method === 'POST') {
        if (!isApp) return send(res, 403, { errors: ['permission denied'] });
        const body = await readBody(req);
        const accessor = String(body.accessor ?? '');
        for (const entry of guests.values()) {
          if (entry.accessor === accessor) entry.revoked = true;
        }
        return send(res, 200, {});
      }

      // KV v2.
      if (!path.startsWith('/v1/ampclone/')) {
        return send(res, 404, { errors: ['no handler for route'] });
      }
      if (!isApp && !isGuest) return send(res, 403, { errors: ['permission denied'] });
      const isWrite = req.method !== 'GET';
      if (isGuest && isWrite) return send(res, 403, { errors: ['permission denied'] });

      if (path === '/v1/ampclone/metadata' && req.method === 'GET') {
        if (url.searchParams.get('list') !== 'true') {
          return send(res, 404, { errors: ['no handler for route'] });
        }
        return send(res, 200, { data: { keys: [...secrets.keys()] } });
      }

      const metadataPrefix = '/v1/ampclone/metadata/';
      if (path.startsWith(metadataPrefix)) {
        const name = decodeURIComponent(path.slice(metadataPrefix.length));
        if (req.method === 'GET') {
          const secret = secrets.get(name);
          if (!secret) return send(res, 404, { errors: ['not found'] });
          return send(res, 200, {
            data: {
              created_time: secret.created,
              updated_time: secret.updated,
              custom_metadata: { description: secret.description },
              version: 1,
            },
          });
        }
        if (req.method === 'POST') {
          const secret = secrets.get(name);
          if (!secret) return send(res, 404, { errors: ['not found'] });
          const body = await readBody(req);
          const custom = (body.custom_metadata ?? {}) as Record<string, unknown>;
          secret.description = String(custom.description ?? '');
          secret.updated = new Date().toISOString();
          return send(res, 200, { data: {} });
        }
        if (req.method === 'DELETE') {
          if (!secrets.delete(name)) return send(res, 404, { errors: ['not found'] });
          res.writeHead(204);
          res.end();
          return;
        }
      }

      const dataPrefix = '/v1/ampclone/data/';
      if (path.startsWith(dataPrefix)) {
        const name = decodeURIComponent(path.slice(dataPrefix.length));
        if (req.method === 'GET') {
          const secret = secrets.get(name);
          if (!secret) return send(res, 404, { errors: ['not found'] });
          return send(res, 200, {
            data: {
              data: { value: secret.value },
              metadata: {
                created_time: secret.created,
                updated_time: secret.updated,
                version: 1,
              },
            },
          });
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const data = (body.data ?? {}) as Record<string, unknown>;
          const value = data.value;
          if (typeof value !== 'string') return send(res, 400, { errors: ['value required'] });
          const now = new Date().toISOString();
          const existing = secrets.get(name);
          secrets.set(name, {
            value,
            description: existing?.description ?? '',
            created: existing?.created ?? now,
            updated: now,
          });
          return send(res, 200, { data: {} });
        }
      }

      send(res, 404, { errors: ['no handler for route'] });
    })().catch((err) => {
      send(res, 500, { errors: [err instanceof Error ? err.message : String(err)] });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function memoryUsage(): { usage: OpenBaoUsage; entries: Map<string, OpenBaoUsageEntry> } {
  const entries = new Map<string, OpenBaoUsageEntry>();
  return {
    entries,
    usage: {
      list: () =>
        [...entries.entries()].map(([name, entry]) => ({ name, ...entry })),
      get: (name) => entries.get(name) ?? null,
      record: (name, threadId) => {
        const entry = entries.get(name) ?? {
          lastUsedAt: null,
          lastThreadId: null,
          lastThreadTitle: null,
          useCount: 0,
        };
        entries.set(name, {
          ...entry,
          lastUsedAt: Date.now(),
          lastThreadId: threadId,
          useCount: entry.useCount + 1,
        });
      },
      delete: (name) => {
        entries.delete(name);
      },
      rename: (from, to) => {
        const entry = entries.get(from);
        if (!entry) return;
        entries.delete(from);
        entries.set(to, entry);
      },
    },
  };
}

test('OpenBaoStore CRUD, usage, guest tokens, and revocation', async () => {
  const fake = await startFakeOpenBao();
  const { usage, entries } = memoryUsage();
  const store = new OpenBaoStore({
    addr: fake.url,
    token: APP_TOKEN,
    mount: 'ampclone',
    guestRole: 'ampclone-guest',
    guestPolicy: 'ampclone-guest',
    appTokenRenewMs: 0,
    valueCacheTtlMs: 0,
    usage,
  });

  try {
    await store.init();
    assert.equal((await store.health()).ok, true);

    const created = await store.create({
      name: 'alpha',
      value: 'first-value',
      description: 'first description',
    });
    assert.equal(created.id, 'alpha');
    assert.equal(created.description, 'first description');
    assert.equal(await store.count(), 1);
    assert.equal(await store.reveal('alpha'), 'first-value');

    const updated = await store.update('alpha', {
      value: 'second-value',
      description: 'second description',
    });
    assert.equal(updated?.description, 'second description');
    assert.equal(await store.reveal('alpha'), 'second-value');

    await store.create({ name: 'beta', value: 'beta-value', description: '' });
    const list = await store.list();
    assert.deepEqual(
      list.map((secret) => secret.name),
      ['alpha', 'beta'],
    );

    const credential = await store.issueGuestCredential('thread-42');
    assert.ok(credential.token);
    assert.ok(credential.accessor);
    assert.equal((await store.validateGuestToken(credential.token))?.threadId, 'thread-42');

    const guestList = await store.guestList(credential.token);
    assert.deepEqual(
      guestList.map((secret) => secret.name),
      ['alpha', 'beta'],
    );
    assert.equal(await store.guestGet(credential.token, 'alpha'), 'second-value');

    const guestWrite = await fetch(`${fake.url}/v1/ampclone/data/should-fail`, {
      method: 'POST',
      headers: {
        'x-vault-token': credential.token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ data: { value: 'nope' } }),
    });
    assert.equal(guestWrite.status, 403, 'guest tokens must be read-only');

    await store.recordGuestUse('alpha', 'thread-42');
    const used = await store.get('alpha');
    assert.equal(used?.useCount, 1);
    assert.equal(used?.lastThreadId, 'thread-42');
    assert.ok(entries.has('alpha'));

    const redaction = await store.valuesForRedaction();
    assert.equal(
      redaction.find((entry) => entry.name === 'alpha')?.value,
      'second-value',
    );

    await store.revokeGuestCredential(credential.accessor);
    assert.equal(await store.validateGuestToken(credential.token), null);

    const renamed = await store.update('alpha', { name: 'gamma' });
    assert.equal(renamed?.name, 'gamma');
    assert.equal(await store.get('alpha'), null);
    assert.equal(await store.reveal('gamma'), 'second-value');
    assert.ok(entries.has('gamma'), 'usage metadata should follow a rename');

    assert.equal(await store.delete('gamma'), true);
    assert.equal(await store.get('gamma'), null);
    assert.equal(entries.has('gamma'), false);
  } finally {
    await store.close();
    await fake.close();
  }
});
