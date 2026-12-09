import os from 'node:os';
import pino from 'pino';
import { traceFields } from './trace.js';

const level = process.env.LOG_LEVEL ?? 'info';

/**
 * Structured logger for secret-access and backend tracing.
 *
 * Values, tokens, and accessors are redacted as a defensive measure even though
 * call sites are not supposed to include them. The mixin automatically attaches
 * the current trace id/actor/thread.
 */
export const log = pino({
  level,
  base: {
    service: 'ampclone',
    pid: process.pid,
    hostname: os.hostname(),
  },
  timestamp: pino.stdTimeFunctions.isoTime,
  mixin: () => traceFields(),
  redact: {
    paths: [
      'value',
      '*.value',
      'token',
      '*.token',
      'accessor',
      '*.accessor',
      'authorization',
      '*.authorization',
      'headers.authorization',
      'headers["x-vault-token"]',
      'req.headers.authorization',
      'req.headers["x-vault-token"]',
      'body',
      '*.body',
      'secret',
      '*.secret',
      'password',
      '*.password',
    ],
    censor: '[redacted]',
  },
});

export const secretLog = log.child({ component: 'secrets' });
