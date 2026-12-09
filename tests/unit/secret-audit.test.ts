import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('secret audit records trace metadata, outcomes, and retention', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klamp-secret-audit-'));
  process.env.DATA_DIR = dir;
  process.env.LOG_LEVEL = 'silent';

  const { db } = await import('../../server/src/db.ts');
  const { listSecretAudit, pruneSecretAudit } = await import('../../server/src/db.ts');
  const { auditSecretAccess, audited } = await import('../../server/src/secret-audit.ts');
  const { withTrace } = await import('../../server/src/trace.ts');

  try {
    await withTrace({ traceId: 'trace-a', actor: 'broker', threadId: 'thread-1' }, async () => {
      auditSecretAccess({
        action: 'get',
        secretName: 'alpha',
        outcome: 'ok',
        statusCode: 200,
        durationMs: 12,
      });
      await audited({ action: 'list', detail: 'count=1' }, async () => {
        throw Object.assign(new Error('permission denied'), { status: 403 });
      }).catch(() => undefined);
    });

    const events = listSecretAudit({ limit: 10 });
    assert.equal(events.length, 2);

    const getEvent = events.find((event) => event.action === 'get');
    assert.ok(getEvent);
    assert.equal(getEvent.traceId, 'trace-a');
    assert.equal(getEvent.actor, 'broker');
    assert.equal(getEvent.threadId, 'thread-1');
    assert.equal(getEvent.secretName, 'alpha');
    assert.equal(getEvent.outcome, 'ok');
    assert.equal(getEvent.statusCode, 200);
    assert.equal(getEvent.durationMs, 12);
    assert.ok(!('value' in getEvent));

    const denied = events.find((event) => event.action === 'list');
    assert.ok(denied);
    assert.equal(denied.outcome, 'denied');
    assert.equal(denied.statusCode, 403);
    assert.match(denied.error ?? '', /permission denied/);

    db.prepare(
      `INSERT INTO secret_audit
        (id, trace_id, created_at, actor, action, secret_name, thread_id, outcome,
         status_code, duration_ms, error, detail)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'old-event',
      'trace-old',
      Date.now() - 40 * 24 * 60 * 60 * 1000,
      'system',
      'token.revoke',
      null,
      null,
      'ok',
      null,
      null,
      null,
      null,
    );
    pruneSecretAudit(30, 50_000);
    assert.equal(
      listSecretAudit({ limit: 10 }).some((event) => event.id === 'old-event'),
      false,
      'old audit events should be pruned',
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
