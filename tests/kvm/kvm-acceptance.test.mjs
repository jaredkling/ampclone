import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  api,
  cleanupEnvironment,
  createThread,
  exists,
  makeEnvironment,
  overlayPath,
  pidAlive,
  preflight,
  proxyRequest,
  qemuArgs,
  qemuImgInfo,
  qemuPidsForDataDir,
  qemuSnapshots,
  readLogTail,
  readMeta,
  root,
  run,
  sshExec,
  startServer,
  stopServer,
  waitForSsh,
  waitForThread,
  WsClient,
} from './harness.mjs';

const WS_ECHO_SERVER = String.raw`
const net = require('net'), crypto = require('crypto');
const port = Number(process.argv[2] || 9100);
net.createServer((sock) => {
  let buf = Buffer.alloc(0), handshaken = false;
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    if (!handshaken) {
      const idx = buf.indexOf('\r\n\r\n');
      if (idx < 0) return;
      const head = buf.slice(0, idx).toString();
      buf = buf.slice(idx + 4);
      const key = (head.match(/Sec-WebSocket-Key: (.*)\r\n/i) || [])[1];
      const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      handshaken = true;
    }
    while (buf.length >= 2) {
      const opcode = buf[0] & 0xf;
      const masked = buf[1] & 0x80;
      let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { len = Number(buf.readBigUInt64BE(2)); off = 10; }
      let mask = null;
      if (masked) { mask = buf.slice(off, off + 4); off += 4; }
      if (buf.length < off + len) return;
      const payload = buf.slice(off, off + len);
      buf = buf.slice(off + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      if (opcode === 1) {
        const out = Buffer.alloc(2 + payload.length);
        out[0] = 0x81; out[1] = payload.length; payload.copy(out, 2); sock.write(out);
      } else if (opcode === 8) sock.end();
    }
  });
}).listen(port, '0.0.0.0');
`;

test('KVM sandbox acceptance', { timeout: 20 * 60_000 }, async (t) => {
  const pre = await preflight();
  t.diagnostic(pre.qemu);
  t.diagnostic(pre.qemuImg);

  const sourceBase = path.join(root, 'data/images/base.qcow2');
  const sourceBaseBefore = exists(sourceBase)
    ? await fs.stat(sourceBase)
    : null;
  const ctx = await makeEnvironment({ buildBase: process.env.KVM_TEST_BUILD_BASE === '1' });
  t.diagnostic(`data dir: ${ctx.dataDir}`);
  t.diagnostic(`app :${ctx.appPort}, proxy :${ctx.proxyPort}, base seeded: ${ctx.seededBase}`);
  let health = null;
  let threadA = null;
  let threadB = null;
  let bootIdBefore = null;
  let sleepPid = null;

  try {
    health = await startServer(ctx);
    assert.equal(health.ok, true);
    assert.equal(health.guestProxy, true, 'guest egress proxy must be running');
    assert.equal(health.restrictedEgress, true, 'restricted egress must be enabled');
    assert.equal(health.secrets, true, 'secrets broker must be running');
    t.diagnostic(`server health: ${JSON.stringify(health)}`);

    await t.test('boots a KVM sandbox with restricted networking', async () => {
      const started = Date.now();
      const created = await createThread(ctx, {
        title: 'kvm thread A',
        model: 'anthropic/claude-sonnet-4.5',
      });
      assert.ok(created.id);
      const state = await waitForThread(ctx, created.id, 'running', 15 * 60_000);
      threadA = state.thread;
      await waitForSsh(ctx, threadA);
      t.diagnostic(`thread A booted in ${Math.round((Date.now() - started) / 1000)}s`);

      assert.ok(threadA.sshPort > 0);
      assert.ok(threadA.diskBytes > 0);
      assert.equal(threadA.vcpu, 2);
      assert.equal(threadA.ramMb, 2048);

      const meta = await readMeta(ctx, threadA.id);
      assert.ok(pidAlive(meta.pid), 'QEMU must be alive');
      const args = qemuArgs(meta.pid);
      assert.ok(args.includes('q35,accel=kvm'), 'must use KVM acceleration');
      assert.equal(args[args.indexOf('-cpu') + 1], 'host');
      const netdev = args[args.indexOf('-netdev') + 1];
      assert.match(netdev, /restrict=on/);
      assert.match(netdev, /hostfwd=tcp:127\.0\.0\.1:\d+-:22/);
      assert.match(
        netdev,
        /guestfwd=tcp:10\.0\.2\.100:3128-cmd:/,
      );
      assert.match(
        netdev,
        /guestfwd=tcp:10\.0\.2\.100:3127-cmd:/,
        'secrets broker must be exposed as a separate guestfwd endpoint',
      );

      const baseInfo = await qemuImgInfo(path.join(ctx.dataDir, 'images/base.qcow2'));
      assert.ok(baseInfo['virtual-size'] > 10 * 1024 ** 3, 'base disk must be 20GB');
      const overlay = await qemuImgInfo(overlayPath(ctx, threadA.id));
      assert.equal(
        path.resolve(overlay['full-backing-filename']),
        path.join(ctx.dataDir, 'images/base.qcow2'),
      );

      const env = await sshExec(
        ctx,
        threadA,
        'set -e; uname -r; nproc; cloud-init status; node --version; echo "DISK_BYTES=$(df -B1 / | awk \'NR==2 {print $2}\')"; echo "PROXY=$http_proxy"; git config --system --get http.proxy; test -f /etc/apt/apt.conf.d/95klamp-proxy; test -f /home/agent/.npmrc; test -f /home/agent/.klamp/artifact/template.html; test -f /home/agent/.klamp/artifact/klamp-artifact.css; echo ARTIFACT_ASSETS=OK; echo OK',
        { timeout: 30_000 },
      );
      assert.equal(env.code, 0, env.stderr);
      assert.match(env.stdout, /cloud-amd64/);
      assert.match(env.stdout, /\n2\n/);
      assert.match(env.stdout, /status: done/);
      const nodeMajor = Number(env.stdout.match(/v(\d+)\./)?.[1]);
      assert.ok(nodeMajor >= 24, `base image must ship Node 24+, got ${nodeMajor}`);
      const diskBytes = Number(env.stdout.match(/DISK_BYTES=(\d+)/)?.[1]);
      assert.ok(
        diskBytes * 1024 > 10 * 1024 ** 3,
        `root filesystem must be expanded to 20GB, got ${diskBytes}`,
      );
      assert.match(env.stdout, /PROXY=http:\/\/10\.0\.2\.100:3128/);
      assert.match(env.stdout, /http:\/\/10\.0\.2\.100:3128/);
      assert.match(env.stdout, /ARTIFACT_ASSETS=OK/);
      assert.match(env.stdout, /OK/);

      const fresh = await api(ctx, '/api/health');
      assert.equal(fresh.body.ready, true, 'prepared base image must exist');
    });

    await t.test('fetches host-managed secrets live inside the guest', async () => {
      const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const gitHost = ctx.openBaoMode ? `klamp-kvm-${runId}.invalid` : 'github.com';
      const secretName = ctx.openBaoMode
        ? `git_${gitHost.replace(/[^a-z0-9]+/g, '_')}`
        : 'github_token';
      const gitUsername = ctx.openBaoMode ? 'git' : 'x-access-token';
      const firstValue = 'ghp_kvm_secret_1234567890';
      const created = await api(ctx, '/api/secrets', {
        method: 'POST',
        body: { name: secretName, value: firstValue, description: 'kvm test token' },
      });
      assert.equal(created.status, 200, JSON.stringify(created.body));
      assert.equal(created.body.value, undefined, 'API must not return the value');

      const list = await api(ctx, '/api/secrets');
      assert.equal(list.status, 200);
      const listed = list.body.find((secret) => secret.name === secretName);
      assert.ok(listed, `created secret missing from list: ${JSON.stringify(list.body)}`);
      assert.equal(listed.value, undefined, 'list must not return values');

      const names = await sshExec(ctx, threadA, 'klamp-secret list', { timeout: 30_000 });
      assert.equal(names.code, 0, names.stderr);
      assert.ok(names.stdout.includes(secretName), names.stdout);

      const fetched = await sshExec(
        ctx,
        threadA,
        `klamp-secret get ${secretName} --raw`,
        { timeout: 30_000 },
      );
      assert.equal(fetched.code, 0, fetched.stderr);
      assert.equal(fetched.stdout, firstValue);

      const hostDb = await fs.readFile(path.join(ctx.dataDir, 'klamp.db'));
      assert.ok(
        !hostDb.includes(Buffer.from(firstValue)),
        'secret value must not be stored in the local SQLite backend',
      );

      const secondValue = 'ghp_kvm_secret_updated_987654';
      const updated = await api(ctx, `/api/secrets/${created.body.id}`, {
        method: 'PATCH',
        body: { value: secondValue },
      });
      assert.equal(updated.status, 200, JSON.stringify(updated.body));

      const fetchedAgain = await sshExec(
        ctx,
        threadA,
        `klamp-secret get ${secretName} --raw`,
        { timeout: 30_000 },
      );
      assert.equal(fetchedAgain.code, 0, fetchedAgain.stderr);
      assert.equal(fetchedAgain.stdout, secondValue, 'lookups must see UI changes immediately');

      const credential = await sshExec(
        ctx,
        threadA,
        `printf "protocol=https\\nhost=${gitHost}\\n\\n" | klamp-secret git-credential`,
        { timeout: 30_000 },
      );
      assert.equal(credential.code, 0, credential.stderr);
      assert.match(credential.stdout, new RegExp(`username=${gitUsername}`));
      assert.match(credential.stdout, new RegExp(`password=${secondValue}`));

      const gitFill = await sshExec(
        ctx,
        threadA,
        `printf "protocol=https\\nhost=${gitHost}\\n\\n" | GIT_TERMINAL_PROMPT=0 git credential fill`,
        { timeout: 30_000 },
      );
      assert.equal(gitFill.code, 0, gitFill.stderr);
      assert.match(gitFill.stdout, new RegExp(`username=${gitUsername}`));
      assert.match(gitFill.stdout, new RegExp(`password=${secondValue}`));

      const unauthorized = await sshExec(
        ctx,
        threadA,
        `curl --noproxy '*' -s --max-time 10 -o /dev/null -w '%{http_code}' -H 'Authorization: Bearer nope' http://10.0.2.100:3127/v1/secrets`,
        { timeout: 30_000 },
      );
      assert.equal(unauthorized.stdout.trim(), '401');

      const usage = await api(ctx, '/api/secrets');
      const usedSecret = usage.body.find((secret) => secret.name === secretName);
      assert.ok(usedSecret, `secret missing from usage list: ${JSON.stringify(usage.body)}`);
      assert.ok(usedSecret.useCount >= 2, 'broker must record real-time secret use');

      const audit = await api(ctx, '/api/secret-audit?limit=100');
      assert.equal(audit.status, 200);
      const events = audit.body;
      assert.ok(
        events.some(
          (event) =>
            event.action === 'create' &&
            event.actor === 'ui' &&
            event.secretName === secretName &&
            event.outcome === 'ok',
        ),
        `missing UI create audit event: ${JSON.stringify(events)}`,
      );
      assert.ok(
        events.some(
          (event) =>
            event.action === 'get' &&
            event.actor === 'broker' &&
            event.secretName === secretName &&
            event.threadId === threadA.id &&
            event.outcome === 'ok',
        ),
        `missing broker get audit event: ${JSON.stringify(events)}`,
      );
      assert.ok(
        events.some(
          (event) =>
            event.action === 'token.issue' &&
            event.threadId === threadA.id &&
            event.outcome === 'ok',
        ),
        `missing guest token issue audit event: ${JSON.stringify(events)}`,
      );
      const auditJson = JSON.stringify(events);
      assert.ok(!auditJson.includes(firstValue), 'audit events must not contain values');
      assert.ok(!auditJson.includes(secondValue), 'audit events must not contain values');

      const removed = await api(ctx, `/api/secrets/${created.body.id}`, { method: 'DELETE' });
      assert.equal(removed.status, 200);
    });

    await t.test('blocks direct host access and only allows public egress through the proxy', async () => {
      const canary = ctx.canaryPort;
      const script = [
        'set +e',
        `HOST_APP=$(curl --noproxy '*' -s --max-time 4 -o /tmp/host-app -w '%{http_code}' http://10.0.2.2:${ctx.appPort}/api/health)`,
        'echo "HOST_APP=$HOST_APP:$(head -c 40 /tmp/host-app)"',
        `HOST_CANARY=$(curl --noproxy '*' -s --max-time 4 -o /tmp/host-canary -w '%{http_code}' http://10.0.2.2:${canary}/canary)`,
        'echo "HOST_CANARY=$HOST_CANARY:$(head -c 40 /tmp/host-canary)"',
        "DIRECT_INTERNET=$(curl --noproxy '*' -s --max-time 5 -o /dev/null -w '%{http_code}' https://openrouter.ai/api/v1/models)",
        'echo "DIRECT_INTERNET=$DIRECT_INTERNET"',
        `PROXY_CANARY=$(curl --noproxy '' -s --max-time 8 -x http://10.0.2.100:3128 -o /tmp/proxy-canary -w '%{http_code}' http://127.0.0.1:${canary}/canary)`,
        'echo "PROXY_CANARY=$PROXY_CANARY:$(head -c 40 /tmp/proxy-canary)"',
        `PROXY_PRIVATE=$(curl --noproxy '' -s --max-time 8 -x http://10.0.2.100:3128 -o /dev/null -w '%{http_code}' http://10.0.2.2:${canary}/canary)`,
        'echo "PROXY_PRIVATE=$PROXY_PRIVATE"',
        'echo "ENV_PROXY=$http_proxy $https_proxy"',
        'echo "NO_PROXY=$no_proxy"',
      ].join('\n');
      const result = await sshExec(ctx, threadA, script, { timeout: 45_000 });
      assert.equal(result.code, 0, result.stderr);
      t.diagnostic(result.stdout.trim());
      const line = (name) => result.stdout.split('\n').find((l) => l.startsWith(`${name}=`)) ?? '';

      const hostApp = line('HOST_APP');
      assert.ok(!hostApp.includes('200:'), `host app reachable from guest: ${hostApp}`);
      assert.ok(!hostApp.includes('"ok":true'), `host API leaked: ${hostApp}`);
      const hostCanary = line('HOST_CANARY');
      assert.ok(!hostCanary.includes('200:canary-ok'), `host canary reachable: ${hostCanary}`);
      const directInternet = line('DIRECT_INTERNET');
      assert.ok(!directInternet.includes('200'), `direct egress still works: ${directInternet}`);
      const proxyCanary = line('PROXY_CANARY');
      assert.match(proxyCanary, /^PROXY_CANARY=200:canary-ok/);
      const proxyPrivate = line('PROXY_PRIVATE');
      assert.match(proxyPrivate, /PROXY_PRIVATE=403/);
      assert.match(line('ENV_PROXY'), /http:\/\/10\.0\.2\.100:3128/);

      // guestfwd must spawn one bridge connection per guest connection; a
      // single persistent chardev would corrupt concurrent HTTP requests.
      const parallel = await sshExec(
        ctx,
        threadA,
        `for i in 1 2 3 4 5; do curl --noproxy '' -s --max-time 10 -x http://10.0.2.100:3128 http://127.0.0.1:${canary}/canary & done; wait`,
        { timeout: 30_000 },
      );
      assert.equal(parallel.code, 0, parallel.stderr);
      assert.equal(
        (parallel.stdout.match(/canary-ok/g) ?? []).length,
        5,
        `concurrent proxy requests failed:\n${parallel.stdout}`,
      );

      if (process.env.KVM_TEST_INTERNET === '1') {
        const internet = await sshExec(
          ctx,
          threadA,
          'curl -sS --max-time 20 -o /dev/null -w "%{http_code}" https://openrouter.ai/api/v1/models; echo; NODE_USE_ENV_PROXY=1 node -e "fetch(\\"https://openrouter.ai/api/v1/models\\").then(r=>console.log(r.status)).catch(e=>{console.error(e.message);process.exit(1)})"',
          { timeout: 60_000 },
        );
        assert.equal(internet.code, 0, internet.stderr);
        assert.match(internet.stdout, /200/);
      }
    });

    await t.test('terminal, file browser, and portals work for the running VM', async () => {
      const terminal = await WsClient.connect(ctx, {
        path: `/api/threads/${threadA.id}/terminal`,
        host: `127.0.0.1:${ctx.appPort}`,
      });
      try {
        await terminal.waitFor((msg) => msg.type === 'status' && msg.state === 'connected', 30_000);
        terminal.sendText(JSON.stringify({ type: 'input', data: 'echo KVM_TERM_OK\r' }));
        await terminal.waitFor(
          (msg) => msg.type === 'data' && String(msg.data).includes('KVM_TERM_OK'),
          15_000,
        );
      } finally {
        terminal.close();
      }

      const putText = await api(
        ctx,
        `/api/threads/${threadA.id}/file?path=${encodeURIComponent('/home/agent/workspace/kvm-file.txt')}`,
        {
          method: 'PUT',
          body: 'hello from file api',
          headers: { 'content-type': 'text/plain' },
        },
      );
      assert.equal(putText.status, 200, JSON.stringify(putText.body));
      const readText = await api(
        ctx,
        `/api/threads/${threadA.id}/file-text?path=${encodeURIComponent('/home/agent/workspace/kvm-file.txt')}`,
      );
      assert.equal(readText.body.content, 'hello from file api');

      const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
      const putBinary = await api(
        ctx,
        `/api/threads/${threadA.id}/file?path=${encodeURIComponent('/home/agent/workspace/kvm-file.bin')}`,
        {
          method: 'PUT',
          body: binary,
          headers: { 'content-type': 'application/octet-stream' },
        },
      );
      assert.equal(putBinary.status, 200);
      const listing = await api(
        ctx,
        `/api/threads/${threadA.id}/files?path=${encodeURIComponent('/home/agent/workspace')}`,
      );
      assert.ok(listing.body.entries.some((entry) => entry.name === 'kvm-file.txt'));
      assert.ok(listing.body.entries.some((entry) => entry.name === 'kvm-file.bin' && entry.size === binary.length));
      const mkdir = await api(ctx, `/api/threads/${threadA.id}/mkdir`, {
        method: 'POST',
        body: { path: '/home/agent/workspace/kvm-dir' },
      });
      assert.equal(mkdir.status, 200);
      const removed = await api(
        ctx,
        `/api/threads/${threadA.id}/file?path=${encodeURIComponent('/home/agent/workspace/kvm-file.bin')}`,
        { method: 'DELETE' },
      );
      assert.equal(removed.status, 200);

      const startHttp = await sshExec(
        ctx,
        threadA,
        "cd /home/agent/workspace && printf 'portal-body' > portal.txt && (nohup python3 -m http.server 8000 --bind 0.0.0.0 >/tmp/http.log 2>&1 &) && sleep 1 && curl -s http://127.0.0.1:8000/portal.txt",
        { timeout: 30_000 },
      );
      assert.equal(startHttp.code, 0, startHttp.stderr);
      assert.match(startHttp.stdout, /portal-body/);
      const portalRes = await api(ctx, `/api/threads/${threadA.id}/portals`, {
        method: 'POST',
        body: { port: 8000, name: 'KVM portal' },
      });
      assert.equal(portalRes.status, 200, JSON.stringify(portalRes.body));
      const portal = portalRes.body;
      assert.match(portal.url, new RegExp(`${ctx.appPort}$`));
      const viaPortal = await proxyRequest(ctx, {
        host: portal.host,
        path: '/portal.txt',
      });
      assert.equal(viaPortal.status, 200);
      assert.equal(viaPortal.body, 'portal-body');

      const uploaded = await api(
        ctx,
        `/api/threads/${threadA.id}/file?path=${encodeURIComponent('/home/agent/ws-echo.cjs')}`,
        {
          method: 'PUT',
          body: WS_ECHO_SERVER,
          headers: { 'content-type': 'text/plain' },
        },
      );
      assert.equal(uploaded.status, 200);
      const startWs = await sshExec(
        ctx,
        threadA,
        "nohup /usr/bin/node /home/agent/ws-echo.cjs 9100 >/tmp/ws-echo.log 2>&1 & for i in $(seq 1 30); do (exec 3<>/dev/tcp/127.0.0.1/9100) 2>/dev/null && exit 0; sleep 0.2; done; echo '--- guest ws log'; cat /tmp/ws-echo.log; pgrep -af ws-echo || true; exit 1",
        { timeout: 30_000 },
      );
      assert.equal(
        startWs.code,
        0,
        `guest WS server failed\nstdout:\n${startWs.stdout}\nstderr:\n${startWs.stderr}`,
      );
      const wsPortalRes = await api(ctx, `/api/threads/${threadA.id}/portals`, {
        method: 'POST',
        body: { port: 9100, name: 'KVM WS portal' },
      });
      assert.equal(wsPortalRes.status, 200, JSON.stringify(wsPortalRes.body));
      const ws = await WsClient.connect(ctx, {
        path: '/',
        host: wsPortalRes.body.host,
      });
      try {
        ws.sendText('hello portal');
        const echoed = await ws.waitFor((msg) => msg === 'hello portal', 15_000);
        assert.equal(echoed, 'hello portal');
      } finally {
        ws.close();
      }
    });

    await t.test('agent tools execute inside the sandbox and publish artifacts', async () => {
      const patched = await api(ctx, `/api/threads/${threadA.id}`, {
        method: 'PATCH',
        body: { model: 'mock/model' },
      });
      assert.equal(patched.status, 200);
      const sent = await api(ctx, `/api/threads/${threadA.id}/messages`, {
        method: 'POST',
        body: { content: 'Run the complete smoke test' },
      });
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      const deadline = Date.now() + 120_000;
      let state = null;
      while (Date.now() < deadline) {
        const res = await api(ctx, `/api/threads/${threadA.id}`);
        state = res.body;
        if (!state.run) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      assert.equal(state.run, null, 'agent run did not finish');
      const messages = state.messages;
      assert.ok(messages.some((m) => m.role === 'tool' && /hello from the mock agent/.test(m.payload.content ?? '')));
      assert.ok(messages.some((m) => m.role === 'tool' && /Published artifact/.test(m.payload.content ?? '')));
      assert.ok(messages.some((m) => m.role === 'assistant' && /Smoke test complete/.test(m.payload.content ?? '')));
      assert.ok(state.thread.cost > 0, 'usage cost should be recorded');

      const file = await sshExec(ctx, threadA, 'cat /home/agent/workspace/agent.txt', {
        timeout: 15_000,
      });
      assert.match(file.stdout, /hello from the mock agent/);
      const artifacts = await api(ctx, `/api/artifacts?threadId=${threadA.id}`);
      assert.ok(artifacts.body.length >= 1, 'artifact should be published');
      const raw = await fetch(
        `http://127.0.0.1:${ctx.appPort}${artifacts.body[0].url}`,
      );
      assert.equal(raw.status, 200);
      assert.match(await raw.text(), /hello from the mock agent/);
    });

    await t.test('new threads share the base through copy-on-write overlays', async () => {
      const created = await createThread(ctx, {
        title: 'kvm thread B',
        model: 'anthropic/claude-sonnet-4.5',
      });
      const state = await waitForThread(ctx, created.id, 'running', 5 * 60_000);
      threadB = state.thread;
      await waitForSsh(ctx, threadB);
      assert.notEqual(threadA.sshPort, threadB.sshPort, 'SSH ports must be unique');
      assert.ok(threadB.diskBytes < 100 * 1024 * 1024, `COW overlay too large: ${threadB.diskBytes}`);

      const overlayB = await qemuImgInfo(overlayPath(ctx, threadB.id));
      assert.equal(
        path.resolve(overlayB['full-backing-filename']),
        path.join(ctx.dataDir, 'images/base.qcow2'),
      );
      assert.ok(overlayB['virtual-size'] > 10 * 1024 ** 3);

      const bMeta = await readMeta(ctx, threadB.id);
      assert.ok(pidAlive(bMeta.pid));
      assert.match(qemuArgs(bMeta.pid)[qemuArgs(bMeta.pid).indexOf('-netdev') + 1], /restrict=on/);

      await sshExec(ctx, threadA, 'printf cow-marker > /home/agent/workspace/cow-marker');
      const bCheck = await sshExec(ctx, threadB, 'test ! -e /home/agent/workspace/cow-marker && echo isolated');
      assert.match(bCheck.stdout, /isolated/);

      if (sourceBaseBefore) {
        const after = await fs.stat(sourceBase);
        assert.equal(after.mtimeMs, sourceBaseBefore.mtimeMs, 'shared base image was modified');
        assert.equal(after.size, sourceBaseBefore.size);
      }
    });

    await t.test('suspend saves full VM state and resume restores processes and portals', async () => {
      const before = await api(ctx, `/api/threads/${threadA.id}`);
      const bootId = (await sshExec(ctx, threadA, 'cat /proc/sys/kernel/random/boot_id')).stdout.trim();
      const bg = await sshExec(
        ctx,
        threadA,
        'printf suspend-marker > /home/agent/workspace/suspend-marker; nohup sleep 3000 >/dev/null 2>&1 & echo $!',
      );
      sleepPid = Number(bg.stdout.trim().split('\n').pop());
      assert.ok(sleepPid > 0);
      const qemuBefore = (await readMeta(ctx, threadA.id)).pid;

      const suspended = await api(ctx, `/api/threads/${threadA.id}/suspend`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(suspended.status, 200, JSON.stringify(suspended.body));
      const afterSuspend = await waitForThread(ctx, threadA.id, 'suspended', 30_000);
      assert.equal(pidAlive(qemuBefore), false, 'QEMU must exit after savevm');
      assert.ok(
        afterSuspend.thread.diskBytes > before.body.thread.diskBytes + 1024 * 1024,
        `suspend should grow the overlay with VM RAM (before=${before.body.thread.diskBytes}, after=${afterSuspend.thread.diskBytes})`,
      );
      const snapshots = await qemuSnapshots(overlayPath(ctx, threadA.id));
      assert.ok(snapshots.includes('klampstate'), `missing klampstate snapshot: ${snapshots}`);

      const portalsBefore = await api(ctx, `/api/threads/${threadA.id}/portals`);
      const httpPortal = portalsBefore.body.find((p) => p.port === 8000);
      assert.ok(httpPortal);
      const resumeStarted = Date.now();
      const waking = await proxyRequest(ctx, { host: httpPortal.host, path: '/portal.txt' });
      assert.equal(waking.status, 503, 'a suspended portal must show the wake page');
      assert.match(waking.body, /Waking VM/);
      const resumed = await waitForThread(ctx, threadA.id, 'running', 60_000);
      const resumeMs = Date.now() - resumeStarted;
      t.diagnostic(`portal-triggered resume took ${resumeMs}ms`);
      assert.ok(resumeMs < 30_000, `resume too slow: ${resumeMs}ms`);
      assert.equal(resumed.thread.vmState, 'running');

      const meta = await readMeta(ctx, threadA.id);
      assert.notEqual(meta.pid, qemuBefore);
      assert.ok(qemuArgs(meta.pid).includes('-loadvm'));
      assert.equal(qemuArgs(meta.pid)[qemuArgs(meta.pid).indexOf('-loadvm') + 1], 'klampstate');

      await waitForSsh(ctx, threadA);
      const restored = await sshExec(
        ctx,
        threadA,
        `cat /proc/sys/kernel/random/boot_id; cat /home/agent/workspace/suspend-marker; kill -0 ${sleepPid} && echo PROCESS_ALIVE`,
      );
      assert.equal(restored.code, 0, restored.stderr);
      assert.equal(restored.stdout.split('\n')[0], bootId, 'guest boot_id changed across resume');
      assert.match(restored.stdout, /suspend-marker/);
      assert.match(restored.stdout, /PROCESS_ALIVE/);

      const portalAfter = await proxyRequest(ctx, { host: httpPortal.host, path: '/portal.txt' });
      assert.equal(portalAfter.status, 200);
      assert.equal(portalAfter.body, 'portal-body');
    });

    await t.test('adopts a running QEMU after a server crash', async () => {
      const metaBefore = await readMeta(ctx, threadA.id);
      let bootId = (await sshExec(ctx, threadA, 'cat /proc/sys/kernel/random/boot_id')).stdout.trim();
      const canary = ctx.canaryPort;
      await sshExec(
        ctx,
        threadA,
        `printf 'canary-ok' >/dev/null; curl --noproxy '' -s --max-time 8 -x http://10.0.2.100:3128 http://127.0.0.1:${canary}/canary > /tmp/canary-before; cat /tmp/canary-before`,
      );

      await stopServer(ctx, { force: true });
      assert.equal(pidAlive(metaBefore.pid), true, 'QEMU should survive a crashed app');

      health = await startServer(ctx);
      assert.equal(health.guestProxy, true);
      const adopted = await waitForThread(ctx, threadA.id, 'running', 30_000);
      assert.equal(adopted.thread.vmState, 'running');
      await waitForSsh(ctx, adopted.thread);
      const metaAfter = await readMeta(ctx, threadA.id);
      assert.equal(metaAfter.pid, metaBefore.pid, 'app should adopt the existing QEMU process');
      const adoptedNetdev =
        qemuArgs(metaAfter.pid)[qemuArgs(metaAfter.pid).indexOf('-netdev') + 1];
      t.diagnostic(`adopted netdev: ${adoptedNetdev}`);
      const check = await sshExec(
        ctx,
        threadA,
        `cat /proc/sys/kernel/random/boot_id; curl --noproxy '' -sS --max-time 8 -x http://10.0.2.100:3128 http://127.0.0.1:${canary}/canary; echo "CURL_EXIT=$?"`,
        { timeout: 20_000 },
      );
      t.diagnostic(`post-adoption egress:\n${check.stdout}${check.stderr}`);
      assert.equal(check.stdout.split('\n')[0], bootId);
      assert.match(check.stdout, /canary-ok/, 'egress proxy must keep working across adoption');

      const portals = await api(ctx, `/api/threads/${threadA.id}/portals`);
      const httpPortal = portals.body.find((p) => p.port === 8000);
      assert.ok(httpPortal);
      const viaPortal = await proxyRequest(ctx, { host: httpPortal.host, path: '/portal.txt' });
      assert.equal(viaPortal.status, 200);

      // Adopted QEMUs have no ChildProcess handle; the idle monitor must
      // notice if one dies and surface/recover the thread.
      const adoptedPid = (await readMeta(ctx, threadA.id)).pid;
      process.kill(adoptedPid, 'SIGKILL');
      const monitorDeadline = Date.now() + 35_000;
      let monitored = null;
      while (Date.now() < monitorDeadline) {
        const res = await api(ctx, `/api/threads/${threadA.id}`);
        monitored = res.body.thread;
        if (monitored.vmState === 'stopped') break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      assert.equal(monitored?.vmState, 'stopped', 'monitor did not detect adopted QEMU death');
      assert.match(monitored?.vmError ?? '', /exited unexpectedly/);
      const recovered = await api(ctx, `/api/threads/${threadA.id}/start`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(recovered.status, 200);
      threadA = (await waitForThread(ctx, threadA.id, 'running', 10_000)).thread;
      await waitForSsh(ctx, threadA);
      const recovery = await sshExec(
        ctx,
        threadA,
        'printf suspend-marker > /home/agent/workspace/suspend-marker; sync; cat /proc/sys/kernel/random/boot_id; nohup sleep 3000 >/dev/null 2>&1 & echo $!',
        { timeout: 20_000 },
      );
      assert.equal(recovery.code, 0, recovery.stderr);
      bootId = recovery.stdout.split('\n')[0];
      sleepPid = Number(recovery.stdout.trim().split('\n').pop());
      assert.ok(sleepPid > 0);

      // Graceful app shutdown must suspend running VMs and persist state.
      const runningPid = (await readMeta(ctx, threadA.id)).pid;
      await stopServer(ctx);
      assert.equal(pidAlive(runningPid), false, 'graceful shutdown must stop QEMU');
      const stoppedMeta = await readMeta(ctx, threadA.id);
      assert.equal(stoppedMeta.suspended, true);
      assert.ok((await qemuSnapshots(overlayPath(ctx, threadA.id))).includes('klampstate'));

      health = await startServer(ctx);
      assert.equal(health.guestProxy, true);
      await waitForThread(ctx, threadA.id, 'suspended', 30_000);
      const restarted = await api(ctx, `/api/threads/${threadA.id}/start`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(restarted.status, 200);
      await waitForSsh(ctx, threadA);
      const stillThere = await sshExec(
        ctx,
        threadA,
        'cat /proc/sys/kernel/random/boot_id; cat /home/agent/workspace/suspend-marker; kill -0 ' +
          `${sleepPid} && echo PROCESS_ALIVE`,
      );
      assert.equal(stillThere.stdout.split('\n')[0], bootId);
      assert.match(stillThere.stdout, /suspend-marker/);
      assert.match(stillThere.stdout, /PROCESS_ALIVE/);
    });

    await t.test('surfaces an unexpected QEMU exit and cold-recovers', async () => {
      // The graceful-shutdown test above suspends every running VM, including B.
      let b = await api(ctx, `/api/threads/${threadB.id}`);
      if (b.body.thread.vmState !== 'running') {
        const started = await api(ctx, `/api/threads/${threadB.id}/start`, {
          method: 'POST',
          timeout: 120_000,
        });
        assert.equal(started.status, 200);
        b = await api(ctx, `/api/threads/${threadB.id}`);
      }
      await waitForSsh(ctx, b.body.thread);
      threadB = b.body.thread;

      const before = await sshExec(
        ctx,
        threadB,
        'printf crash-marker > /home/agent/workspace/crash-marker; sync; cat /proc/sys/kernel/random/boot_id',
        { timeout: 20_000 },
      );
      assert.equal(before.code, 0, before.stderr);
      const crashBootId = before.stdout.split('\n')[0];
      const pid = (await readMeta(ctx, threadB.id)).pid;
      process.kill(pid, 'SIGKILL');

      const deadline = Date.now() + 20_000;
      let state = null;
      while (Date.now() < deadline) {
        const res = await api(ctx, `/api/threads/${threadB.id}`);
        state = res.body.thread;
        if (state.vmState === 'stopped') break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.equal(state.vmState, 'stopped', `QEMU crash not surfaced: ${JSON.stringify(state)}`);
      assert.match(state.vmError ?? '', /exited unexpectedly/);
      assert.equal(pidAlive(pid), false);

      const restarted = await api(ctx, `/api/threads/${threadB.id}/start`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(restarted.status, 200);
      await waitForSsh(ctx, threadB);
      const after = await sshExec(
        ctx,
        threadB,
        'cat /proc/sys/kernel/random/boot_id; cat /home/agent/workspace/crash-marker',
        { timeout: 20_000 },
      );
      assert.notEqual(after.stdout.split('\n')[0], crashBootId);
      assert.match(after.stdout, /crash-marker/);
      threadB = (await waitForThread(ctx, threadB.id, 'running', 10_000)).thread;
    });

    await t.test('idle monitor suspends a running VM', async () => {
      let b = await api(ctx, `/api/threads/${threadB.id}`);
      if (b.body.thread.vmState !== 'running') {
        await api(ctx, `/api/threads/${threadB.id}/start`, { method: 'POST', timeout: 120_000 });
        b = await api(ctx, `/api/threads/${threadB.id}`);
      }
      await waitForSsh(ctx, b.body.thread);
      const marker = await sshExec(
        ctx,
        threadB,
        'printf reset-marker > /home/agent/workspace/reset-marker; cat /proc/sys/kernel/random/boot_id',
        { timeout: 20_000 },
      );
      assert.equal(marker.code, 0, marker.stderr);
      bootIdBefore = marker.stdout.trim();
      assert.ok(bootIdBefore);

      const settings = await api(ctx, '/api/settings', {
        method: 'PATCH',
        body: { idleSuspendSeconds: 2 },
      });
      assert.equal(settings.status, 200);
      const deadline = Date.now() + 60_000;
      let state = b.body.thread.vmState;
      while (Date.now() < deadline) {
        const res = await api(ctx, `/api/threads/${threadB.id}`);
        state = res.body.thread.vmState;
        if (state === 'suspended') break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      assert.equal(state, 'suspended', 'idle VM was not suspended');
      const meta = await readMeta(ctx, threadB.id);
      assert.equal(pidAlive(meta.pid), false);
      await api(ctx, '/api/settings', {
        method: 'PATCH',
        body: { idleSuspendSeconds: 600 },
      });
    });

    await t.test('cold shutdown, cold boot, reset, and delete clean up correctly', async () => {
      const before = await api(ctx, `/api/threads/${threadB.id}`);
      assert.ok(bootIdBefore, 'idle test should have recorded the pre-suspend boot id');

      const shutdown = await api(ctx, `/api/threads/${threadB.id}/shutdown`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(shutdown.status, 200);
      await waitForThread(ctx, threadB.id, 'stopped', 30_000);
      assert.equal(pidAlive((await readMeta(ctx, threadB.id)).pid ?? 0), false);
      assert.deepEqual(
        await qemuSnapshots(overlayPath(ctx, threadB.id)),
        [],
        'shutdown should drop the memory snapshot',
      );
      const afterShutdown = await api(ctx, `/api/threads/${threadB.id}`);
      assert.ok(afterShutdown.body.thread.diskBytes < before.body.thread.diskBytes);

      const cold = await api(ctx, `/api/threads/${threadB.id}/start`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(cold.status, 200);
      await waitForSsh(ctx, threadB);
      const coldCheck = await sshExec(
        ctx,
        threadB,
        'cat /proc/sys/kernel/random/boot_id; cat /home/agent/workspace/reset-marker',
      );
      assert.notEqual(coldCheck.stdout.split('\n')[0], bootIdBefore, 'cold boot reused saved VM state');
      assert.match(coldCheck.stdout, /reset-marker/);
      const coldMeta = await readMeta(ctx, threadB.id);
      assert.ok(!qemuArgs(coldMeta.pid).includes('-loadvm'));

      const reset = await api(ctx, `/api/threads/${threadB.id}/reset`, {
        method: 'POST',
        timeout: 120_000,
      });
      assert.equal(reset.status, 200);
      await waitForThread(ctx, threadB.id, 'running', 5 * 60_000);
      await waitForSsh(ctx, threadB);
      const resetCheck = await sshExec(
        ctx,
        threadB,
        'cat /proc/sys/kernel/random/boot_id; echo "WS_COUNT=$(ls -A /home/agent/workspace | wc -l)"; echo "DISK_BYTES=$(df -B1 / | awk \'NR==2 {print $2}\')"',
      );
      assert.notEqual(resetCheck.stdout.split('\n')[0], bootIdBefore);
      assert.equal(resetCheck.stdout.match(/WS_COUNT=(\d+)/)?.[1], '0');
      const resetDisk = Number(resetCheck.stdout.match(/DISK_BYTES=(\d+)/)?.[1]);
      assert.ok(resetDisk * 1024 > 10 * 1024 ** 3);

      const metaB = await readMeta(ctx, threadB.id);
      const killTarget = metaB.pid;
      const deleted = await api(ctx, `/api/threads/${threadB.id}`, { method: 'DELETE' });
      assert.equal(deleted.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(pidAlive(killTarget), false, 'delete must stop QEMU');
      assert.equal(exists(path.join(ctx.dataDir, 'vms', threadB.id)), false);
      assert.equal((await api(ctx, `/api/threads/${threadB.id}`)).status, 404);
      threadB = null;

      const deletedA = await api(ctx, `/api/threads/${threadA.id}`, { method: 'DELETE' });
      assert.equal(deletedA.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(exists(path.join(ctx.dataDir, 'vms', threadA.id)), false);
      threadA = null;
      assert.deepEqual(qemuPidsForDataDir(ctx.dataDir), [], 'orphan QEMU processes remain');
    });

    await t.test('concurrent thread and portal creation allocates unique ports', async () => {
      const started = Date.now();
      const [c1, c2] = await Promise.all([
        createThread(ctx, { title: 'concurrent 1', model: 'anthropic/claude-sonnet-4.5' }),
        createThread(ctx, { title: 'concurrent 2', model: 'anthropic/claude-sonnet-4.5' }),
      ]);
      const [s1, s2] = await Promise.all([
        waitForThread(ctx, c1.id, 'running', 5 * 60_000),
        waitForThread(ctx, c2.id, 'running', 5 * 60_000),
      ]);
      t.diagnostic(`two concurrent sandboxes booted in ${Math.round((Date.now() - started) / 1000)}s`);
      assert.notEqual(s1.thread.sshPort, s2.thread.sshPort, 'concurrent SSH port collision');
      assert.notEqual(s1.thread.id, s2.thread.id);

      const [p1, p2] = await Promise.all([
        api(ctx, `/api/threads/${c1.id}/portals`, {
          method: 'POST',
          body: { port: 8080, name: 'concurrent portal 1' },
        }),
        api(ctx, `/api/threads/${c2.id}/portals`, {
          method: 'POST',
          body: { port: 8080, name: 'concurrent portal 2' },
        }),
      ]);
      assert.equal(p1.status, 200, JSON.stringify(p1.body));
      assert.equal(p2.status, 200, JSON.stringify(p2.body));
      assert.notEqual(p1.body.hostPort, p2.body.hostPort, 'concurrent portal host-port collision');
      assert.notEqual(p1.body.host, p2.body.host);

      await Promise.all([
        api(ctx, `/api/threads/${c1.id}/portals/${p1.body.id}`, { method: 'DELETE' }),
        api(ctx, `/api/threads/${c2.id}/portals/${p2.body.id}`, { method: 'DELETE' }),
      ]);
      const [d1, d2] = await Promise.all([
        api(ctx, `/api/threads/${c1.id}`, { method: 'DELETE', timeout: 120_000 }),
        api(ctx, `/api/threads/${c2.id}`, { method: 'DELETE', timeout: 120_000 }),
      ]);
      assert.equal(d1.status, 200);
      assert.equal(d2.status, 200);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(exists(path.join(ctx.dataDir, 'vms', c1.id)), false);
      assert.equal(exists(path.join(ctx.dataDir, 'vms', c2.id)), false);
      assert.deepEqual(qemuPidsForDataDir(ctx.dataDir), []);
    });
  } catch (err) {
    t.diagnostic(await readLogTail(ctx, 120));
    throw err;
  } finally {
    await cleanupEnvironment(ctx);
    assert.deepEqual(
      qemuPidsForDataDir(ctx.dataDir),
      [],
      'cleanup left orphan QEMU processes',
    );
    assert.equal(exists(ctx.dataDir), false, 'temporary test data was not removed');
    if (sourceBaseBefore) {
      const after = await fs.stat(sourceBase);
      assert.equal(after.mtimeMs, sourceBaseBefore.mtimeMs, 'project base image changed');
    }
  }
});
