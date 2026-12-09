import type { FastifyInstance } from 'fastify';
import type {
  Secret,
  SecretAuditActor,
  SecretAuditEvent,
  SecretAuditOutcome,
  SecretInput,
  SecretPatch,
} from '@klamp/shared';
import { listSecretAudit } from '../db.js';
import { broadcast } from '../events.js';
import { secretLog } from '../log.js';
import { audited } from '../secret-audit.js';
import { isInternalSecretName, isValidSecretName } from '../secret-core.js';
import { getSecretStore } from '../store.js';
import { withTrace } from '../trace.js';
import { errorMessage } from '../util.js';

const MAX_VALUE_BYTES = 64 * 1024;

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

function parseName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!isValidSecretName(name) || isInternalSecretName(name)) {
    throw httpError(
      400,
      'Secret names must start with a letter or underscore and contain only letters, digits, and underscores (max 128 chars); the _klamp_ prefix is reserved.',
    );
  }
  return name;
}

function parseValue(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw httpError(400, 'Secret value cannot be empty');
  }
  if (Buffer.byteLength(raw) > MAX_VALUE_BYTES) {
    throw httpError(400, `Secret value is too large (max ${MAX_VALUE_BYTES} bytes)`);
  }
  return raw;
}

function parseDescription(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().slice(0, 300) : '';
}

async function storeOrThrow<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    const status =
      typeof (err as { status?: number }).status === 'number'
        ? (err as { status: number }).status
        : 0;
    if (status === 404) throw httpError(404, errorMessage(err));
    if (status === 409) throw httpError(409, errorMessage(err));
    if (status === 403 || status === 401) {
      throw httpError(502, `Secret backend rejected the app token: ${errorMessage(err)}`);
    }
    throw httpError(503, `Secret backend unavailable: ${errorMessage(err)}`);
  }
}

export async function secretRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/secrets', async (req): Promise<Secret[]> =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const secrets = await storeOrThrow(() => getSecretStore().list());
      const visible = secrets.filter((secret) => !isInternalSecretName(secret.name));
      secretLog.debug({ action: 'list', detail: `count=${visible.length}` }, 'secret list');
      return visible;
    }),
  );

  app.post('/api/secrets', async (req): Promise<Secret> =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const body = (req.body ?? {}) as SecretInput;
      return audited(
        {
          action: 'create',
          secretName: typeof body.name === 'string' ? body.name.trim() : null,
        },
        async () => {
          const name = parseName(body.name);
          const value = parseValue(body.value);
          const store = getSecretStore();
          if (await storeOrThrow(() => store.getByName(name))) {
            throw httpError(409, `A secret named "${name}" already exists`);
          }
          const secret = await storeOrThrow(() =>
            store.create({
              name,
              value,
              description: parseDescription(body.description),
            }),
          );
          broadcast({ type: 'secret.updated' });
          return secret;
        },
      );
    }),
  );

  app.patch('/api/secrets/:id', async (req): Promise<Secret> =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const { id } = req.params as { id: string };
      if (isInternalSecretName(id)) throw httpError(404, 'Secret not found');
      const body = (req.body ?? {}) as SecretPatch;
      return audited(
        {
          action: 'update',
          secretName: id,
          detail: body.name && body.name !== id ? 'rename requested' : null,
        },
        async () => {
          const store = getSecretStore();
          const existing = await storeOrThrow(() => store.get(id));
          if (!existing) throw httpError(404, 'Secret not found');

          const patch: SecretPatch = {};
          if (body.name !== undefined) {
            const name = parseName(body.name);
            const conflict = await storeOrThrow(() => store.getByName(name));
            if (conflict && conflict.id !== id) {
              throw httpError(409, `A secret named "${name}" already exists`);
            }
            patch.name = name;
          }
          if (body.description !== undefined) {
            patch.description = parseDescription(body.description);
          }
          if (body.value !== undefined) {
            patch.value = parseValue(body.value);
          }

          const updated = await storeOrThrow(() => store.update(id, patch));
          if (!updated) throw httpError(404, 'Secret not found');
          broadcast({ type: 'secret.updated' });
          return updated;
        },
      );
    }),
  );

  app.post('/api/secrets/:id/reveal', async (req) =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const { id } = req.params as { id: string };
      if (isInternalSecretName(id)) throw httpError(404, 'Secret not found');
      return audited({ action: 'reveal', secretName: id }, async () => {
        const store = getSecretStore();
        if (!(await storeOrThrow(() => store.get(id)))) {
          throw httpError(404, 'Secret not found');
        }
        const value = await storeOrThrow(() => store.reveal(id));
        return { value };
      });
    }),
  );

  app.delete('/api/secrets/:id', async (req) =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const { id } = req.params as { id: string };
      if (isInternalSecretName(id)) throw httpError(404, 'Secret not found');
      return audited({ action: 'delete', secretName: id }, async () => {
        const removed = await storeOrThrow(() => getSecretStore().delete(id));
        if (!removed) throw httpError(404, 'Secret not found');
        broadcast({ type: 'secret.updated' });
        return { ok: true };
      });
    }),
  );

  app.get('/api/secret-audit', async (req): Promise<SecretAuditEvent[]> =>
    withTrace({ traceId: req.id, actor: 'ui' }, async () => {
      const query = req.query as {
        limit?: string;
        secret?: string;
        threadId?: string;
        actor?: string;
        outcome?: string;
      };
      const actor: SecretAuditActor | undefined =
        query.actor === 'ui' || query.actor === 'broker' || query.actor === 'system'
          ? query.actor
          : undefined;
      const outcome: SecretAuditOutcome | undefined =
        query.outcome === 'ok' || query.outcome === 'denied' || query.outcome === 'error'
          ? query.outcome
          : undefined;
      const requested = Number(query.limit ?? 50);
      return listSecretAudit({
        limit: Number.isFinite(requested) ? requested : 50,
        secretName: query.secret,
        threadId: query.threadId,
        actor,
        outcome,
      });
    }),
  );
}
