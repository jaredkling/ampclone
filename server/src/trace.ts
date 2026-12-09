import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';

export type TraceActor = 'ui' | 'broker' | 'system';

export interface TraceContext {
  traceId: string;
  actor: TraceActor;
  threadId?: string;
}

const storage = new AsyncLocalStorage<TraceContext>();

export function newTraceId(): string {
  return crypto.randomUUID();
}

export function currentTrace(): TraceContext | undefined {
  return storage.getStore();
}

export function traceId(): string {
  return storage.getStore()?.traceId ?? newTraceId();
}

export function withTrace<T>(ctx: Partial<TraceContext>, fn: () => Promise<T>): Promise<T>;
export function withTrace<T>(ctx: Partial<TraceContext>, fn: () => T): T;
export function withTrace<T>(
  ctx: Partial<TraceContext>,
  fn: () => T | Promise<T>,
): T | Promise<T> {
  const parent = storage.getStore();
  const context: TraceContext = {
    traceId: ctx.traceId ?? parent?.traceId ?? newTraceId(),
    actor: ctx.actor ?? parent?.actor ?? 'system',
    threadId: ctx.threadId ?? parent?.threadId,
  };
  return storage.run(context, fn);
}

/** Fields suitable for structured logs without exposing request bodies. */
export function traceFields(): Record<string, unknown> {
  const ctx = storage.getStore();
  return ctx
    ? {
        traceId: ctx.traceId,
        actor: ctx.actor,
        ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
      }
    : {};
}
