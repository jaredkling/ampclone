import crypto from 'node:crypto';

/** Secret names double as environment-variable names inside the guest. */
const SECRET_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export function isValidSecretName(name: string): boolean {
  return SECRET_NAME_RE.test(name);
}

/** Secrets with this prefix are app-managed and hidden from guests and the UI. */
export const INTERNAL_SECRET_PREFIX = '_klamp_';
/** Pre-rebrand internal names still count as internal until migrated. */
const LEGACY_INTERNAL_SECRET_PREFIX = '_amp_';

export function isInternalSecretName(name: string): boolean {
  return (
    name.startsWith(INTERNAL_SECRET_PREFIX) || name.startsWith(LEGACY_INTERNAL_SECRET_PREFIX)
  );
}

const ENCRYPTION_VERSION = 'v1';

/**
 * Encrypt a secret value with AES-256-GCM. The ciphertext is safe to store in
 * SQLite; the key lives in DATA_DIR/secrets/master.key (or SECRETS_MASTER_KEY).
 */
export function encryptSecretValue(value: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    ENCRYPTION_VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join('.');
}

export function decryptSecretValue(encoded: string, key: Buffer): string {
  const parts = encoded.split('.');
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_VERSION) {
    throw new Error('Unsupported secret ciphertext format');
  }
  const iv = Buffer.from(parts[1]!, 'base64url');
  const tag = Buffer.from(parts[2]!, 'base64url');
  const ciphertext = Buffer.from(parts[3]!, 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

/**
 * Stable per-thread broker token. The thread id is embedded for logging and a
 * future per-thread scope check; the HMAC makes it unforgeable without the
 * host master key.
 */
export function deriveThreadToken(masterKey: Buffer, threadId: string): string {
  const signature = crypto
    .createHmac('sha256', masterKey)
    .update(`thread:${threadId}`)
    .digest('base64url');
  return `${threadId}.${signature}`;
}

export function verifyThreadToken(masterKey: Buffer, token: string): string | null {
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const threadId = token.slice(0, dot);
  const supplied = token.slice(dot + 1);
  const expected = crypto
    .createHmac('sha256', masterKey)
    .update(`thread:${threadId}`)
    .digest('base64url');
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return null;
  return crypto.timingSafeEqual(a, b) ? threadId : null;
}

export interface RedactionValue {
  name: string;
  value: string;
}

/**
 * Replace known secret values in text with a labelled marker. Short values are
 * ignored because they would over-redact ordinary prose (and are usually not
 * secrets worth protecting).
 */
export function redactValues(text: string, values: RedactionValue[]): string {
  let output = text;
  const ordered = [...values]
    .filter(({ value }) => value.length >= 8)
    .sort((a, b) => b.value.length - a.value.length);
  for (const { name, value } of ordered) {
    if (!output.includes(value)) continue;
    output = output.split(value).join(`[redacted:${name}]`);
  }
  return output;
}
