import type {
  SecretAuditActor,
  SecretAuditOutcome,
} from '@klamp/shared';
import { recordSecretAudit } from './db.js';
import { secretLog } from './log.js';
import { currentTrace, newTraceId } from './trace.js';
import { errorMessage } from './util.js';

export interface SecretAuditInput {
  action: string;
  secretName?: string | null;
  threadId?: string | null;
  actor?: SecretAuditActor;
  outcome: SecretAuditOutcome;
  statusCode?: number | null;
  durationMs?: number | null;
  error?: string | null;
  detail?: string | null;
}

function statusOf(err: unknown): number | null {
  const value = (err as { status?: unknown; statusCode?: unknown }).status ??
    (err as { statusCode?: unknown }).statusCode;
  return typeof value === 'number' ? value : null;
}

/** Structured log + durable audit row. Never pass secret values here. */
export function auditSecretAccess(input: SecretAuditInput): void {
  const trace = currentTrace();
  const traceId = trace?.traceId ?? newTraceId();
  const actor = input.actor ?? trace?.actor ?? 'system';
  const threadId = input.threadId ?? trace?.threadId ?? null;

  const fields = {
    action: input.action,
    outcome: input.outcome,
    secretName: input.secretName ?? undefined,
    threadId: threadId ?? undefined,
    statusCode: input.statusCode ?? undefined,
    durationMs: input.durationMs ?? undefined,
    detail: input.detail ?? undefined,
    error: input.error ?? undefined,
  };
  if (input.outcome === 'ok') {
    secretLog.info(fields, 'secret access');
  } else {
    secretLog.warn(fields, 'secret access');
  }

  try {
    recordSecretAudit({
      traceId,
      actor,
      action: input.action,
      secretName: input.secretName ?? null,
      threadId,
      outcome: input.outcome,
      statusCode: input.statusCode ?? null,
      durationMs: input.durationMs ?? null,
      error: input.error ?? null,
      detail: input.detail ?? null,
    });
  } catch (err) {
    // Audit persistence should not break the operation being audited.
    secretLog.error(
      { action: input.action, error: errorMessage(err) },
      'could not persist secret audit event',
    );
  }
}

export async function audited<T>(
  input: { action: string; secretName?: string | null; threadId?: string | null; detail?: string | null },
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await fn();
    auditSecretAccess({
      action: input.action,
      secretName: input.secretName,
      threadId: input.threadId,
      detail: input.detail,
      outcome: 'ok',
      durationMs: Date.now() - started,
    });
    return result;
  } catch (err) {
    const statusCode = statusOf(err);
    auditSecretAccess({
      action: input.action,
      secretName: input.secretName,
      threadId: input.threadId,
      detail: input.detail,
      outcome: statusCode === 401 || statusCode === 403 ? 'denied' : 'error',
      statusCode,
      durationMs: Date.now() - started,
      error: errorMessage(err),
    });
    throw err;
  }
}
