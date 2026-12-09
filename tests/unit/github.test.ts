import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function readForm(req: http.IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => resolve(new URLSearchParams(raw)));
    req.on('error', reject);
  });
}

function send(res: http.ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function startFakeGitHub(): Promise<{ url: string; close: () => Promise<void> }> {
  let tokenExchanges = 0;
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://fake.invalid');
      if (url.pathname === '/login/device/code' && req.method === 'POST') {
        const form = await readForm(req);
        assert.equal(form.get('client_id'), 'test-client');
        assert.equal(form.get('scope'), 'repo workflow');
        return send(res, {
          device_code: 'device-code-1',
          user_code: 'ABCD-1234',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 1,
        });
      }
      if (url.pathname === '/login/oauth/access_token' && req.method === 'POST') {
        const form = await readForm(req);
        assert.equal(form.get('client_id'), 'test-client');
        if (form.get('grant_type') === 'refresh_token') {
          assert.equal(form.get('refresh_token'), 'ghr_test');
          return send(res, {
            access_token: 'gho_refreshed',
            token_type: 'bearer',
            scope: 'repo workflow',
            refresh_token: 'ghr_refreshed',
            expires_in: 3600,
            refresh_token_expires_in: 7200,
          });
        }
        assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
        assert.equal(form.get('device_code'), 'device-code-1');
        tokenExchanges += 1;
        if (tokenExchanges === 1) return send(res, { error: 'authorization_pending' });
        return send(res, {
          access_token: 'gho_test',
          token_type: 'bearer',
          scope: 'repo workflow',
          refresh_token: 'ghr_test',
          expires_in: 3600,
          refresh_token_expires_in: 7200,
        });
      }
      if (url.pathname === '/user' && req.method === 'GET') {
        const auth = req.headers.authorization ?? '';
        if (!auth.startsWith('Bearer gho_')) {
          return send(res, { message: 'not authorized' }, 401);
        }
        return send(res, { login: 'octocat' });
      }
      send(res, { message: 'not found' }, 404);
    })().catch((err) => send(res, { message: String(err) }, 500));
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

test('GitHub device flow stores, refreshes, and removes OAuth tokens', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klamp-github-'));
  const fake = await startFakeGitHub();
  process.env.DATA_DIR = dir;
  process.env.SECRETS_BACKEND = 'local';
  process.env.LOG_LEVEL = 'silent';
  process.env.GITHUB_OAUTH_CLIENT_ID = 'test-client';
  process.env.GITHUB_OAUTH_BASE_URL = fake.url;
  process.env.GITHUB_API_BASE_URL = fake.url;

  const { db, listSecretAudit } = await import('../../server/src/db.ts');
  const { initSecretStore, getSecretStore } = await import('../../server/src/store.ts');
  const github = await import('../../server/src/github.ts');

  try {
    await initSecretStore();
    const store = getSecretStore();

    const initial = await github.getGitHubStatus();
    assert.equal(initial.configured, true);
    assert.equal(initial.connected, false);

    const flow = await github.startGitHubDeviceFlow();
    assert.equal(flow.userCode, 'ABCD-1234');
    assert.equal(flow.interval, 1);

    const pending = await github.pollGitHubDeviceFlow(flow.flowId);
    assert.equal(pending.status, 'pending');

    // Do not poll again from the UI: the server-side poller must complete the
    // flow on its own after the browser/modal is gone.
    await new Promise((resolve) => setTimeout(resolve, 1800));

    const connected = await github.pollGitHubDeviceFlow(flow.flowId);
    assert.equal(connected.status, 'connected');
    assert.equal(connected.account.login, 'octocat');
    assert.deepEqual(connected.account.scopes, ['repo', 'workflow']);
    assert.equal(connected.account.hasRefreshToken, true);

    const accessSecret = await store.getByName('github_token');
    assert.ok(accessSecret);
    assert.equal(await store.reveal(accessSecret.id), 'gho_test');
    const refreshSecret = await store.getByName('_klamp_github_refresh_token');
    assert.ok(refreshSecret);

    const status = await github.getGitHubStatus();
    assert.equal(status.connected, true);
    assert.equal(status.login, 'octocat');
    assert.equal(status.hasRefreshToken, true);

    await github.refreshGitHubToken();
    const refreshed = await store.getByName('github_token');
    assert.ok(refreshed);
    assert.equal(await store.reveal(refreshed.id), 'gho_refreshed');
    assert.equal((await store.getByName('_klamp_github_refresh_token'))?.name, '_klamp_github_refresh_token');

    await github.disconnectGitHub();
    assert.equal(await store.getByName('github_token'), null);
    assert.equal(await store.getByName('_klamp_github_refresh_token'), null);
    assert.equal((await github.getGitHubStatus()).connected, false);

    const actions = listSecretAudit({ limit: 20 }).map((event) => event.action);
    assert.ok(actions.includes('github.connect'));
    assert.ok(actions.includes('github.refresh'));
    assert.ok(actions.includes('github.disconnect'));
  } finally {
    github.stopGitHubRefreshLoop();
    github.resetGitHubDeviceFlows();
    db.close();
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
