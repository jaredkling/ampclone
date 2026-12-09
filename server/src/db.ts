import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  Artifact,
  ArtifactVersion,
  ChatMessage,
  ChatPayload,
  ModelUsage,
  Portal,
  Run,
  RunStatus,
  Secret,
  SecretAuditActor,
  SecretAuditEvent,
  SecretAuditOutcome,
  Settings,
  Stats,
  Thread,
  ThreadUsage,
  UsageTotals,
  VmState,
} from '@klamp/shared';
import { config, paths } from './config.js';
import { newId, now } from './util.js';

fs.mkdirSync(path.dirname(paths.db), { recursive: true });

// Adopt the pre-rebrand database on first start so existing threads survive.
const legacyDb = path.join(config.dataDir, 'ampclone.db');
if (!fs.existsSync(paths.db) && fs.existsSync(legacyDb)) {
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${legacyDb}${suffix}`;
    if (fs.existsSync(from)) fs.renameSync(from, `${paths.db}${suffix}`);
  }
}

export const db = new DatabaseSync(paths.db);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS threads (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    model TEXT NOT NULL,
    workdir TEXT NOT NULL,
    vm_state TEXT NOT NULL DEFAULT 'provisioning',
    vm_error TEXT,
    ssh_port INTEGER,
    vcpu INTEGER NOT NULL,
    ram_mb INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    payload TEXT NOT NULL,
    run_id TEXT,
    created_at INTEGER NOT NULL,
    meta TEXT
  );
  CREATE INDEX IF NOT EXISTS messages_thread_idx ON messages(thread_id, created_at);

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    model TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    error TEXT,
    cost REAL NOT NULL DEFAULT 0,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS runs_thread_idx ON runs(thread_id, started_at);

  CREATE TABLE IF NOT EXISTS usage (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    run_id TEXT,
    model TEXT NOT NULL,
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS usage_thread_idx ON usage(thread_id, created_at);

  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    disk_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER,
    version INTEGER NOT NULL DEFAULT 1
  );
  CREATE INDEX IF NOT EXISTS artifacts_thread_idx ON artifacts(thread_id, created_at);
  CREATE INDEX IF NOT EXISTS artifacts_thread_name_idx ON artifacts(thread_id, name);

  CREATE TABLE IF NOT EXISTS artifact_versions (
    id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    disk_path TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(artifact_id, version)
  );
  CREATE INDEX IF NOT EXISTS artifact_versions_artifact_idx
    ON artifact_versions(artifact_id, version DESC);

  CREATE TABLE IF NOT EXISTS portals (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    port INTEGER NOT NULL,
    host_port INTEGER NOT NULL UNIQUE,
    name TEXT NOT NULL,
    host TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    UNIQUE(thread_id, port)
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS secrets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL DEFAULT '',
    value_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_used_at INTEGER,
    last_thread_id TEXT,
    use_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS secret_usage (
    name TEXT PRIMARY KEY,
    last_used_at INTEGER,
    last_thread_id TEXT,
    use_count INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS secret_audit (
    id TEXT PRIMARY KEY,
    trace_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    secret_name TEXT,
    thread_id TEXT,
    outcome TEXT NOT NULL,
    status_code INTEGER,
    duration_ms INTEGER,
    error TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS secret_audit_created_idx ON secret_audit(created_at);
  CREATE INDEX IF NOT EXISTS secret_audit_name_idx ON secret_audit(secret_name, created_at);
  CREATE INDEX IF NOT EXISTS secret_audit_thread_idx ON secret_audit(thread_id, created_at);
`);

// Existing databases predate artifact versioning. Add the current-version
// columns and backfill one version row for each existing artifact.
const artifactColumns = db.prepare('PRAGMA table_info(artifacts)').all() as {
  name: string;
}[];
if (!artifactColumns.some((column) => column.name === 'version')) {
  db.exec('ALTER TABLE artifacts ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
}
if (!artifactColumns.some((column) => column.name === 'updated_at')) {
  db.exec('ALTER TABLE artifacts ADD COLUMN updated_at INTEGER');
}
db.exec('UPDATE artifacts SET updated_at = created_at WHERE updated_at IS NULL');
const missingArtifactVersions = db
  .prepare(
    `SELECT a.* FROM artifacts a
     LEFT JOIN artifact_versions v ON v.artifact_id = a.id
     WHERE v.id IS NULL`,
  )
  .all() as {
  id: string;
  version?: number | null;
  mime: string;
  size: number;
  disk_path: string;
  created_at: number;
}[];
for (const artifact of missingArtifactVersions) {
  db.prepare(
    `INSERT INTO artifact_versions
       (id, artifact_id, version, mime, size, disk_path, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(),
    artifact.id,
    artifact.version ?? 1,
    artifact.mime,
    artifact.size,
    artifact.disk_path,
    artifact.created_at,
  );
}

// Older rows could share a name (e.g. resume-final.png published repeatedly).
// Collapse each thread/name group into one artifact with its old rows as
// versions, preserving every disk file.
type MigrationArtifactRow = {
  id: string;
  thread_id: string;
  name: string;
  description: string;
  mime: string;
  size: number;
  disk_path: string;
  created_at: number;
  version?: number | null;
  updated_at?: number | null;
};
const duplicateArtifactNames = db
  .prepare(
    `SELECT thread_id, name, COUNT(*) AS n
     FROM artifacts
     GROUP BY thread_id, name
     HAVING n > 1`,
  )
  .all() as { thread_id: string; name: string; n: number }[];
for (const group of duplicateArtifactNames) {
  const rows = db
    .prepare(
      `SELECT * FROM artifacts
       WHERE thread_id = ? AND name = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(group.thread_id, group.name) as MigrationArtifactRow[];
  if (rows.length < 2) continue;
  const canonical = rows[0]!;
  const latest = rows[rows.length - 1]!;
  const ids = rows.map((row) => row.id);
  const placeholders = ids.map(() => '?').join(', ');

  db.prepare(`DELETE FROM artifact_versions WHERE artifact_id IN (${placeholders})`).run(...ids);
  rows.forEach((row, index) => {
    db.prepare(
      `INSERT INTO artifact_versions
         (id, artifact_id, version, mime, size, disk_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      canonical.id,
      index + 1,
      row.mime,
      row.size,
      row.disk_path,
      row.created_at,
    );
  });
  db.prepare(
    `UPDATE artifacts
     SET description = ?, mime = ?, size = ?, disk_path = ?, version = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    latest.description,
    latest.mime,
    latest.size,
    latest.disk_path,
    rows.length,
    latest.created_at,
    canonical.id,
  );
  const duplicateIds = ids.slice(1);
  if (duplicateIds.length > 0) {
    db.prepare(
      `DELETE FROM artifacts WHERE id IN (${duplicateIds.map(() => '?').join(', ')})`,
    ).run(...duplicateIds);
  }
}

type ThreadRow = {
  id: string;
  slug: string;
  title: string;
  model: string;
  workdir: string;
  vm_state: string;
  vm_error: string | null;
  ssh_port: number | null;
  vcpu: number;
  ram_mb: number;
  created_at: number;
  updated_at: number;
  last_activity_at: number;
  cost?: number | null;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  message_count?: number | null;
};

const THREAD_SELECT = `
  SELECT t.*,
    COALESCE(u.cost, 0) AS cost,
    COALESCE(u.prompt_tokens, 0) AS prompt_tokens,
    COALESCE(u.completion_tokens, 0) AS completion_tokens,
    (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS message_count
  FROM threads t
  LEFT JOIN (
    SELECT thread_id, SUM(cost) AS cost, SUM(prompt_tokens) AS prompt_tokens,
           SUM(completion_tokens) AS completion_tokens
    FROM usage GROUP BY thread_id
  ) u ON u.thread_id = t.id
`;

function toThread(row: ThreadRow): Thread {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    model: row.model,
    workdir: row.workdir,
    vmState: row.vm_state as VmState,
    vmError: row.vm_error,
    sshPort: row.ssh_port,
    vcpu: row.vcpu,
    ramMb: row.ram_mb,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    cost: Number(row.cost ?? 0),
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    messageCount: Number(row.message_count ?? 0),
    diskBytes: 0,
  };
}

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export function getSetting(key: string): string | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function deleteSetting(key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

export function getOpenRouterKey(): { key: string; source: 'env' | 'settings' | 'none' } {
  if (config.openRouterKeyEnv) return { key: config.openRouterKeyEnv, source: 'env' };
  const stored = getSetting('openrouter_key');
  if (stored) return { key: stored, source: 'settings' };
  return { key: '', source: 'none' };
}

export function getEffectiveSettings(): Pick<
  Settings,
  'defaultModel' | 'idleSuspendSeconds' | 'vmVcpu' | 'vmRamMb' | 'portalDomain' | 'appPort'
> {
  return {
    defaultModel: getSetting('default_model') ?? config.defaultModel,
    idleSuspendSeconds: Number(
      getSetting('idle_suspend_seconds') ?? config.vm.idleSuspendSeconds,
    ),
    vmVcpu: Number(getSetting('vm_vcpu') ?? config.vm.vcpu),
    vmRamMb: Number(getSetting('vm_ram_mb') ?? config.vm.ramMb),
    portalDomain: config.portalDomain,
    appPort: config.publicPort,
  };
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

type SecretRow = {
  id: string;
  name: string;
  description: string;
  value_enc: string;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  last_thread_id: string | null;
  use_count: number;
  last_thread_title?: string | null;
};

function toSecret(row: SecretRow): Secret {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    lastThreadId: row.last_thread_id,
    lastThreadTitle: row.last_thread_title ?? null,
    useCount: Number(row.use_count ?? 0),
  };
}

const SECRET_SELECT = `
  SELECT s.*, t.title AS last_thread_title
  FROM secrets s
  LEFT JOIN threads t ON t.id = s.last_thread_id
`;

export function listSecrets(): Secret[] {
  const rows = db
    .prepare(`${SECRET_SELECT} ORDER BY s.name COLLATE NOCASE ASC`)
    .all() as SecretRow[];
  return rows.map(toSecret);
}

export function getSecret(id: string): Secret | null {
  const row = db.prepare(`${SECRET_SELECT} WHERE s.id = ?`).get(id) as SecretRow | undefined;
  return row ? toSecret(row) : null;
}

export function getSecretByName(name: string): Secret | null {
  const row = db.prepare(`${SECRET_SELECT} WHERE s.name = ?`).get(name) as SecretRow | undefined;
  return row ? toSecret(row) : null;
}

/** Internal: returns the encrypted payload, never exposed through the API. */
export function getSecretCiphertext(id: string): string | null {
  const row = db.prepare('SELECT value_enc FROM secrets WHERE id = ?').get(id) as
    | { value_enc: string }
    | undefined;
  return row?.value_enc ?? null;
}

export function getSecretCiphertextByName(name: string): string | null {
  const row = db.prepare('SELECT value_enc FROM secrets WHERE name = ?').get(name) as
    | { value_enc: string }
    | undefined;
  return row?.value_enc ?? null;
}

export function createSecret(input: {
  name: string;
  description: string;
  valueEnc: string;
}): Secret {
  const id = newId();
  const ts = now();
  db.prepare(
    `INSERT INTO secrets (id, name, description, value_enc, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.name, input.description, input.valueEnc, ts, ts);
  return getSecret(id)!;
}

export function updateSecret(
  id: string,
  patch: Partial<{
    name: string;
    description: string;
    valueEnc: string;
  }>,
): Secret | null {
  const map: Record<string, string> = {
    name: 'name',
    description: 'description',
    valueEnc: 'value_enc',
  };
  const sets: string[] = [];
  const values: (string | number)[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = map[key];
    if (!column || value === undefined) continue;
    sets.push(`${column} = ?`);
    values.push(value);
  }
  if (sets.length === 0) return getSecret(id);
  sets.push('updated_at = ?');
  values.push(now());
  values.push(id);
  db.prepare(`UPDATE secrets SET ${sets.join(', ')} WHERE id = ?`).run(...values);
  return getSecret(id);
}

export function deleteSecret(id: string): Secret | null {
  const secret = getSecret(id);
  if (!secret) return null;
  db.prepare('DELETE FROM secrets WHERE id = ?').run(id);
  return secret;
}

export function recordSecretUse(id: string, threadId: string): void {
  db.prepare(
    `UPDATE secrets
     SET use_count = use_count + 1, last_used_at = ?, last_thread_id = ?
     WHERE id = ?`,
  ).run(now(), threadId, id);
}

export function listSecretValuesForRedaction(): { name: string; valueEnc: string }[] {
  const rows = db.prepare('SELECT name, value_enc FROM secrets').all() as {
    name: string;
    value_enc: string;
  }[];
  return rows.map((row) => ({ name: row.name, valueEnc: row.value_enc }));
}

export function listSecretNames(): string[] {
  const rows = db.prepare('SELECT name FROM secrets ORDER BY name COLLATE NOCASE ASC').all() as {
    name: string;
  }[];
  return rows.map((row) => row.name);
}

// Usage metadata for backends (such as OpenBao) that do not store values in
// SQLite. This table never contains secret values.
export interface SecretUsage {
  name: string;
  lastUsedAt: number | null;
  lastThreadId: string | null;
  lastThreadTitle: string | null;
  useCount: number;
}

type SecretUsageRow = {
  name: string;
  last_used_at: number | null;
  last_thread_id: string | null;
  use_count: number;
  last_thread_title?: string | null;
};

const SECRET_USAGE_SELECT = `
  SELECT u.name, u.last_used_at, u.last_thread_id, u.use_count,
         t.title AS last_thread_title
  FROM secret_usage u
  LEFT JOIN threads t ON t.id = u.last_thread_id
`;

function toSecretUsage(row: SecretUsageRow): SecretUsage {
  return {
    name: row.name,
    lastUsedAt: row.last_used_at,
    lastThreadId: row.last_thread_id,
    lastThreadTitle: row.last_thread_title ?? null,
    useCount: Number(row.use_count ?? 0),
  };
}

export function listSecretUsage(): SecretUsage[] {
  const rows = db.prepare(`${SECRET_USAGE_SELECT} ORDER BY u.name COLLATE NOCASE ASC`).all() as SecretUsageRow[];
  return rows.map(toSecretUsage);
}

export function getSecretUsage(name: string): SecretUsage | null {
  const row = db.prepare(`${SECRET_USAGE_SELECT} WHERE u.name = ?`).get(name) as
    | SecretUsageRow
    | undefined;
  return row ? toSecretUsage(row) : null;
}

export function recordSecretUsage(name: string, threadId: string): void {
  db.prepare(
    `INSERT INTO secret_usage (name, last_used_at, last_thread_id, use_count)
     VALUES (?, ?, ?, 1)
     ON CONFLICT(name) DO UPDATE SET
       last_used_at = excluded.last_used_at,
       last_thread_id = excluded.last_thread_id,
       use_count = secret_usage.use_count + 1`,
  ).run(name, now(), threadId);
}

export function deleteSecretUsage(name: string): void {
  db.prepare('DELETE FROM secret_usage WHERE name = ?').run(name);
}

export function renameSecretUsage(from: string, to: string): void {
  if (from === to) return;
  const source = getSecretUsage(from);
  if (!source) return;
  const target = getSecretUsage(to);
  if (target) {
    db.prepare(
      `UPDATE secret_usage
       SET use_count = use_count + ?,
           last_used_at = MAX(COALESCE(last_used_at, 0), ?),
           last_thread_id = COALESCE(?, last_thread_id)
       WHERE name = ?`,
    ).run(source.useCount, source.lastUsedAt ?? 0, source.lastThreadId, to);
    deleteSecretUsage(from);
    return;
  }
  db.prepare('UPDATE secret_usage SET name = ? WHERE name = ?').run(to, from);
}

// ---------------------------------------------------------------------------
// Secret audit log
// ---------------------------------------------------------------------------

type SecretAuditRow = {
  id: string;
  trace_id: string;
  created_at: number;
  actor: string;
  action: string;
  secret_name: string | null;
  thread_id: string | null;
  outcome: string;
  status_code: number | null;
  duration_ms: number | null;
  error: string | null;
  detail: string | null;
  thread_title?: string | null;
};

const SECRET_AUDIT_SELECT = `
  SELECT a.*, t.title AS thread_title
  FROM secret_audit a
  LEFT JOIN threads t ON t.id = a.thread_id
`;

function toSecretAudit(row: SecretAuditRow): SecretAuditEvent {
  return {
    id: row.id,
    traceId: row.trace_id,
    createdAt: row.created_at,
    actor: row.actor as SecretAuditActor,
    action: row.action,
    secretName: row.secret_name,
    threadId: row.thread_id,
    threadTitle: row.thread_title ?? null,
    outcome: row.outcome as SecretAuditOutcome,
    statusCode: row.status_code,
    durationMs: row.duration_ms,
    error: row.error,
    detail: row.detail,
  };
}

let lastAuditPrune = 0;

export function recordSecretAudit(input: {
  traceId: string;
  actor: SecretAuditActor;
  action: string;
  secretName?: string | null;
  threadId?: string | null;
  outcome: SecretAuditOutcome;
  statusCode?: number | null;
  durationMs?: number | null;
  error?: string | null;
  detail?: string | null;
}): void {
  const ts = now();
  db.prepare(
    `INSERT INTO secret_audit
       (id, trace_id, created_at, actor, action, secret_name, thread_id, outcome,
        status_code, duration_ms, error, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    newId(),
    input.traceId.slice(0, 128),
    ts,
    input.actor,
    input.action.slice(0, 64),
    input.secretName?.slice(0, 128) ?? null,
    input.threadId ?? null,
    input.outcome,
    input.statusCode ?? null,
    input.durationMs ?? null,
    input.error?.slice(0, 1000) ?? null,
    input.detail?.slice(0, 1000) ?? null,
  );

  // Keep the audit table bounded without doing this on every insert.
  if (ts - lastAuditPrune > 3_600_000) {
    lastAuditPrune = ts;
    pruneSecretAudit();
  }
}

export function listSecretAudit(opts: {
  limit?: number;
  secretName?: string;
  threadId?: string;
  actor?: SecretAuditActor;
  outcome?: SecretAuditOutcome;
} = {}): SecretAuditEvent[] {
  const limit = Math.max(1, Math.min(500, Math.floor(opts.limit ?? 50)));
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (opts.secretName) {
    where.push('a.secret_name = ?');
    values.push(opts.secretName);
  }
  if (opts.threadId) {
    where.push('a.thread_id = ?');
    values.push(opts.threadId);
  }
  if (opts.actor) {
    where.push('a.actor = ?');
    values.push(opts.actor);
  }
  if (opts.outcome) {
    where.push('a.outcome = ?');
    values.push(opts.outcome);
  }
  const filter = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `${SECRET_AUDIT_SELECT} ${filter}
       ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
    )
    .all(...values, limit) as SecretAuditRow[];
  return rows.map(toSecretAudit);
}

export function pruneSecretAudit(maxAgeDays = 30, maxRows = 50_000): void {
  const cutoff = now() - maxAgeDays * 24 * 60 * 60 * 1000;
  db.prepare('DELETE FROM secret_audit WHERE created_at < ?').run(cutoff);
  db.prepare(
    `DELETE FROM secret_audit
     WHERE id IN (
       SELECT id FROM secret_audit ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?
     )`,
  ).run(maxRows);
}

// ---------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------

export function createThread(input: {
  title: string;
  model: string;
  slug: string;
  workdir: string;
  vcpu: number;
  ramMb: number;
}): Thread {
  const id = newId();
  const ts = now();
  db.prepare(
    `INSERT INTO threads (id, slug, title, model, workdir, vm_state, vcpu, ram_mb,
       created_at, updated_at, last_activity_at, ssh_port)
     VALUES (?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, ?, ?, NULL)`,
  ).run(
    id,
    input.slug,
    input.title,
    input.model,
    input.workdir,
    input.vcpu,
    input.ramMb,
    ts,
    ts,
    ts,
  );
  return getThread(id)!;
}

export function listThreads(): Thread[] {
  const rows = db.prepare(`${THREAD_SELECT} ORDER BY t.updated_at DESC`).all() as ThreadRow[];
  return rows.map(toThread);
}

export function getThread(id: string): Thread | null {
  const row = db.prepare(`${THREAD_SELECT} WHERE t.id = ?`).get(id) as ThreadRow | undefined;
  return row ? toThread(row) : null;
}

export function getThreadBySlug(slug: string): Thread | null {
  const row = db.prepare(`${THREAD_SELECT} WHERE t.slug = ?`).get(slug) as ThreadRow | undefined;
  return row ? toThread(row) : null;
}

export function updateThread(
  id: string,
  patch: Partial<{
    title: string;
    model: string;
    vmState: VmState;
    vmError: string | null;
    sshPort: number | null;
    workdir: string;
  }>,
): void {
  const map: Record<string, string> = {
    title: 'title',
    model: 'model',
    vmState: 'vm_state',
    vmError: 'vm_error',
    sshPort: 'ssh_port',
    workdir: 'workdir',
  };
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = map[key];
    if (!column) continue;
    sets.push(`${column} = ?`);
    values.push(value as string | number | null);
  }
  sets.push('updated_at = ?');
  values.push(now());
  values.push(id);
  db.prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

export function touchThread(id: string): number {
  const ts = now();
  db.prepare('UPDATE threads SET last_activity_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, id);
  return ts;
}

export function deleteThread(id: string): void {
  db.prepare('DELETE FROM threads WHERE id = ?').run(id);
}

export function sshPortInUse(port: number): boolean {
  const row = db.prepare('SELECT 1 AS x FROM threads WHERE ssh_port = ? LIMIT 1').get(port);
  return Boolean(row);
}

export function hostPortInUse(port: number): boolean {
  const row = db.prepare('SELECT 1 AS x FROM portals WHERE host_port = ? LIMIT 1').get(port);
  return Boolean(row);
}

export function setThreadVmState(id: string, state: VmState, error: string | null = null): void {
  db.prepare(
    'UPDATE threads SET vm_state = ?, vm_error = ?, updated_at = ? WHERE id = ?',
  ).run(state, error, now(), id);
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

type MessageRow = {
  id: string;
  thread_id: string;
  role: string;
  payload: string;
  run_id: string | null;
  created_at: number;
  meta?: string | null;
};

function toMessage(row: MessageRow): ChatMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    role: row.role as ChatMessage['role'],
    payload: JSON.parse(row.payload) as ChatPayload,
    runId: row.run_id,
    createdAt: row.created_at,
    meta: row.meta ? JSON.parse(row.meta) : undefined,
  };
}

export function addMessage(
  threadId: string,
  payload: ChatPayload,
  opts: { runId?: string | null; meta?: ChatMessage['meta'] } = {},
): ChatMessage {
  const id = newId();
  const ts = now();
  db.prepare(
    'INSERT INTO messages (id, thread_id, role, payload, run_id, created_at, meta) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    threadId,
    payload.role,
    JSON.stringify(payload),
    opts.runId ?? null,
    ts,
    opts.meta ? JSON.stringify(opts.meta) : null,
  );
  touchThread(threadId);
  return {
    id,
    threadId,
    role: payload.role,
    payload,
    runId: opts.runId ?? null,
    createdAt: ts,
    meta: opts.meta,
  };
}

export function listMessages(threadId: string): ChatMessage[] {
  const rows = db
    .prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ASC, rowid ASC')
    .all(threadId) as MessageRow[];
  return rows.map(toMessage);
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

type RunRow = {
  id: string;
  thread_id: string;
  thread_title?: string | null;
  status: string;
  model: string;
  started_at: number;
  ended_at: number | null;
  error: string | null;
  cost: number;
  prompt_tokens: number;
  completion_tokens: number;
};

function toRun(row: RunRow): Run {
  return {
    id: row.id,
    threadId: row.thread_id,
    threadTitle: row.thread_title ?? undefined,
    status: row.status as RunStatus,
    model: row.model,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    error: row.error,
    cost: row.cost,
    promptTokens: row.prompt_tokens,
    completionTokens: row.completion_tokens,
  };
}

export function createRun(threadId: string, model: string): Run {
  const id = newId();
  db.prepare(
    "INSERT INTO runs (id, thread_id, status, model, started_at) VALUES (?, ?, 'running', ?, ?)",
  ).run(id, threadId, model, now());
  return getRun(id)!;
}

export function getRun(id: string): Run | null {
  const row = db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
  return row ? toRun(row) : null;
}

export function updateRun(
  id: string,
  patch: Partial<{
    status: RunStatus;
    error: string | null;
    cost: number;
    promptTokens: number;
    completionTokens: number;
    endedAt: number;
  }>,
): void {
  const map: Record<string, string> = {
    status: 'status',
    error: 'error',
    cost: 'cost',
    promptTokens: 'prompt_tokens',
    completionTokens: 'completion_tokens',
    endedAt: 'ended_at',
  };
  const sets: string[] = [];
  const values: (string | number | null)[] = [];
  for (const [key, value] of Object.entries(patch)) {
    const column = map[key];
    if (!column) continue;
    sets.push(`${column} = ?`);
    values.push(value as string | number | null);
  }
  if (sets.length === 0) return;
  values.push(id);
  db.prepare(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`).run(...values);
}

export function addUsage(input: {
  threadId: string;
  runId: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  cost: number;
}): void {
  db.prepare(
    'INSERT INTO usage (id, thread_id, run_id, model, prompt_tokens, completion_tokens, cost, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    newId(),
    input.threadId,
    input.runId,
    input.model,
    input.promptTokens,
    input.completionTokens,
    input.cost,
    now(),
  );
  touchThread(input.threadId);
}

export function recentRuns(limit = 20): Run[] {
  const rows = db
    .prepare(
      `SELECT r.*, t.title AS thread_title FROM runs r
       JOIN threads t ON t.id = r.thread_id
       ORDER BY r.started_at DESC LIMIT ?`,
    )
    .all(limit) as RunRow[];
  return rows.map(toRun);
}

export function activeRunForThread(threadId: string): Run | null {
  const row = db
    .prepare("SELECT * FROM runs WHERE thread_id = ? AND status = 'running' ORDER BY started_at DESC LIMIT 1")
    .get(threadId) as RunRow | undefined;
  return row ? toRun(row) : null;
}

// ---------------------------------------------------------------------------
// Artifacts
// ---------------------------------------------------------------------------

type ArtifactRow = {
  id: string;
  thread_id: string;
  name: string;
  description: string;
  mime: string;
  size: number;
  disk_path: string;
  created_at: number;
  updated_at: number | null;
  version: number;
  version_count?: number;
  thread_title?: string | null;
};

type ArtifactVersionRow = {
  id: string;
  artifact_id: string;
  version: number;
  mime: string;
  size: number;
  disk_path: string;
  created_at: number;
};

function toArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    threadId: row.thread_id,
    threadTitle: row.thread_title ?? '',
    name: row.name,
    description: row.description,
    mime: row.mime,
    size: row.size,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
    version: row.version ?? 1,
    versionCount: Number(row.version_count ?? 1),
    url: `/api/artifacts/${row.id}/raw`,
  };
}

function toArtifactVersion(row: ArtifactVersionRow): ArtifactVersion {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    version: row.version,
    mime: row.mime,
    size: row.size,
    createdAt: row.created_at,
    url: `/api/artifacts/${row.artifact_id}/raw?version=${row.version}`,
  };
}

const ARTIFACT_SELECT = `
  SELECT a.*, t.title AS thread_title,
    (SELECT COUNT(*) FROM artifact_versions v WHERE v.artifact_id = a.id) AS version_count
  FROM artifacts a
  JOIN threads t ON t.id = a.thread_id
`;

export function addArtifact(input: {
  threadId: string;
  name: string;
  description: string;
  mime: string;
  size: number;
  diskPath: string;
  /** Publishing the same name again creates a new version (default). */
  replace?: boolean;
}): Artifact {
  const ts = now();
  const existing = getArtifactByName(input.threadId, input.name);
  if (existing && input.replace !== false) {
    const version = existing.version + 1;
    db.prepare(
      `INSERT INTO artifact_versions
         (id, artifact_id, version, mime, size, disk_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      newId(),
      existing.id,
      version,
      input.mime,
      input.size,
      input.diskPath,
      ts,
    );
    db.prepare(
      `UPDATE artifacts
       SET description = ?, mime = ?, size = ?, disk_path = ?, version = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      input.description,
      input.mime,
      input.size,
      input.diskPath,
      version,
      ts,
      existing.id,
    );
    touchThread(input.threadId);
    return getArtifact(existing.id)!;
  }

  const id = newId();
  db.prepare(
    `INSERT INTO artifacts
       (id, thread_id, name, description, mime, size, disk_path, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
  ).run(
    id,
    input.threadId,
    input.name,
    input.description,
    input.mime,
    input.size,
    input.diskPath,
    ts,
    ts,
  );
  db.prepare(
    `INSERT INTO artifact_versions
       (id, artifact_id, version, mime, size, disk_path, created_at)
     VALUES (?, ?, 1, ?, ?, ?, ?)`,
  ).run(newId(), id, input.mime, input.size, input.diskPath, ts);
  touchThread(input.threadId);
  return getArtifact(id)!;
}

export function getArtifact(id: string): Artifact | null {
  const row = db.prepare(`${ARTIFACT_SELECT} WHERE a.id = ?`).get(id) as
    | ArtifactRow
    | undefined;
  return row ? toArtifact(row) : null;
}

export function getArtifactByName(threadId: string, name: string): Artifact | null {
  const row = db
    .prepare(`${ARTIFACT_SELECT} WHERE a.thread_id = ? AND a.name = ?`)
    .get(threadId, name) as ArtifactRow | undefined;
  return row ? toArtifact(row) : null;
}

export function listArtifacts(threadId?: string): Artifact[] {
  const rows = threadId
    ? (db
        .prepare(
          `${ARTIFACT_SELECT}
           WHERE a.thread_id = ?
           ORDER BY COALESCE(a.updated_at, a.created_at) DESC`,
        )
        .all(threadId) as ArtifactRow[])
    : (db
        .prepare(
          `${ARTIFACT_SELECT}
           ORDER BY COALESCE(a.updated_at, a.created_at) DESC`,
        )
        .all() as ArtifactRow[]);
  return rows.map(toArtifact);
}

export function listArtifactVersions(artifactId: string): ArtifactVersion[] {
  const rows = db
    .prepare(
      'SELECT * FROM artifact_versions WHERE artifact_id = ? ORDER BY version DESC',
    )
    .all(artifactId) as ArtifactVersionRow[];
  return rows.map(toArtifactVersion);
}

export function getArtifactVersionFile(
  artifactId: string,
  version: number,
): { diskPath: string; mime: string; size: number } | null {
  const row = db
    .prepare(
      'SELECT disk_path, mime, size FROM artifact_versions WHERE artifact_id = ? AND version = ?',
    )
    .get(artifactId, version) as
    | { disk_path: string; mime: string; size: number }
    | undefined;
  return row
    ? { diskPath: row.disk_path, mime: row.mime, size: Number(row.size) }
    : null;
}

export function getArtifactVersionDiskPaths(artifactId: string): string[] {
  const rows = db
    .prepare(
      'SELECT disk_path FROM artifact_versions WHERE artifact_id = ? ORDER BY version ASC',
    )
    .all(artifactId) as { disk_path: string }[];
  return rows.map((row) => row.disk_path);
}

export function deleteArtifact(id: string): Artifact | null {
  const artifact = getArtifact(id);
  if (!artifact) return null;
  db.prepare('DELETE FROM artifacts WHERE id = ?').run(id);
  return artifact;
}

// ---------------------------------------------------------------------------
// Portals
// ---------------------------------------------------------------------------

type PortalRow = {
  id: string;
  thread_id: string;
  port: number;
  host_port: number;
  name: string;
  host: string;
  created_at: number;
};

function portalUrl(row: PortalRow): string {
  const defaultPort =
    (config.portalScheme === 'http' && config.publicPort === 80) ||
    (config.portalScheme === 'https' && config.publicPort === 443);
  const portSuffix = defaultPort ? '' : `:${config.publicPort}`;
  return `${config.portalScheme}://${row.host}${portSuffix}`;
}

export function toPortal(row: PortalRow): Portal {
  return {
    id: row.id,
    threadId: row.thread_id,
    port: row.port,
    hostPort: row.host_port,
    name: row.name,
    host: row.host,
    url: portalUrl(row),
  };
}

export function listPortals(threadId: string): Portal[] {
  const rows = db
    .prepare('SELECT * FROM portals WHERE thread_id = ? ORDER BY created_at ASC')
    .all(threadId) as PortalRow[];
  return rows.map(toPortal);
}

export function listAllPortals(): Portal[] {
  const rows = db.prepare('SELECT * FROM portals ORDER BY created_at ASC').all() as PortalRow[];
  return rows.map(toPortal);
}

export function getPortalByHost(host: string): Portal | null {
  const row = db.prepare('SELECT * FROM portals WHERE host = ?').get(host) as PortalRow | undefined;
  return row ? toPortal(row) : null;
}

export function getPortal(threadId: string, port: number): Portal | null {
  const row = db
    .prepare('SELECT * FROM portals WHERE thread_id = ? AND port = ?')
    .get(threadId, port) as PortalRow | undefined;
  return row ? toPortal(row) : null;
}

export function addPortal(input: {
  threadId: string;
  port: number;
  hostPort: number;
  name: string;
  host: string;
}): Portal {
  const id = newId();
  db.prepare(
    'INSERT INTO portals (id, thread_id, port, host_port, name, host, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, input.threadId, input.port, input.hostPort, input.name, input.host, now());
  touchThread(input.threadId);
  const row = db.prepare('SELECT * FROM portals WHERE id = ?').get(id) as PortalRow;
  return toPortal(row);
}

export function deletePortal(id: string): Portal | null {
  const row = db.prepare('SELECT * FROM portals WHERE id = ?').get(id) as PortalRow | undefined;
  if (!row) return null;
  db.prepare('DELETE FROM portals WHERE id = ?').run(id);
  return toPortal(row);
}

// ---------------------------------------------------------------------------
// Stats
// ---------------------------------------------------------------------------

function totalsSince(since: number, until = Number.MAX_SAFE_INTEGER): UsageTotals {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(cost), 0) AS cost, COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens, COUNT(*) AS runs
       FROM usage WHERE created_at >= ? AND created_at < ?`,
    )
    .get(since, until) as {
    cost: number;
    prompt_tokens: number;
    completion_tokens: number;
    runs: number;
  };
  return {
    cost: Number(row.cost),
    promptTokens: Number(row.prompt_tokens),
    completionTokens: Number(row.completion_tokens),
    runs: Number(row.runs),
  };
}

export function getStats(): Omit<Stats, 'diskBytes' | 'runningVms'> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const startOfMonth = new Date();
  startOfMonth.setDate(1);
  startOfMonth.setHours(0, 0, 0, 0);

  const byThread = db
    .prepare(
      `SELECT u.thread_id, t.title, SUM(u.cost) AS cost, SUM(u.prompt_tokens) AS prompt_tokens,
              SUM(u.completion_tokens) AS completion_tokens, COUNT(*) AS runs
       FROM usage u JOIN threads t ON t.id = u.thread_id
       GROUP BY u.thread_id ORDER BY cost DESC LIMIT 50`,
    )
    .all() as {
    thread_id: string;
    title: string;
    cost: number;
    prompt_tokens: number;
    completion_tokens: number;
    runs: number;
  }[];

  const byModel = db
    .prepare(
      `SELECT model, SUM(cost) AS cost, SUM(prompt_tokens) AS prompt_tokens,
              SUM(completion_tokens) AS completion_tokens, COUNT(*) AS runs
       FROM usage GROUP BY model ORDER BY cost DESC LIMIT 50`,
    )
    .all() as {
    model: string;
    cost: number;
    prompt_tokens: number;
    completion_tokens: number;
    runs: number;
  }[];

  const threads = db.prepare('SELECT COUNT(*) AS n FROM threads').get() as { n: number };
  const artifacts = db.prepare('SELECT COUNT(*) AS n FROM artifacts').get() as { n: number };

  return {
    today: totalsSince(startOfDay.getTime()),
    month: totalsSince(startOfMonth.getTime()),
    allTime: totalsSince(0),
    byThread: byThread.map(
      (r): ThreadUsage => ({
        threadId: r.thread_id,
        title: r.title,
        cost: Number(r.cost),
        promptTokens: Number(r.prompt_tokens),
        completionTokens: Number(r.completion_tokens),
        runs: Number(r.runs),
      }),
    ),
    byModel: byModel.map(
      (r): ModelUsage => ({
        model: r.model,
        cost: Number(r.cost),
        promptTokens: Number(r.prompt_tokens),
        completionTokens: Number(r.completion_tokens),
        runs: Number(r.runs),
      }),
    ),
    recentRuns: recentRuns(15),
    threads: Number(threads.n),
    totalVms: Number(threads.n),
    artifacts: Number(artifacts.n),
  };
}
