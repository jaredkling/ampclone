import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import { config, paths } from './config.js';
import { decryptSecretValue, deriveThreadToken, encryptSecretValue, verifyThreadToken } from './secret-core.js';
import { ensureDir } from './util.js';

let masterKey: Buffer | null = null;
let masterKeyPromise: Promise<Buffer> | null = null;

/**
 * The master key encrypts local-backend secret values at rest. Set
 * SECRETS_MASTER_KEY to keep the key out of DATA_DIR (so a database/disk
 * backup alone cannot reveal values); otherwise a random key file is created
 * under DATA_DIR/secrets.
 */
export async function ensureSecretsMasterKey(): Promise<Buffer> {
  if (masterKey) return masterKey;
  if (masterKeyPromise) return masterKeyPromise;
  masterKeyPromise = (async () => {
    if (config.secrets.masterKeyEnv) {
      // Derive a fixed 32-byte key from the configured passphrase.
      return crypto.createHash('sha256').update(config.secrets.masterKeyEnv).digest();
    }
    await ensureDir(paths.secrets);
    try {
      const raw = await fsp.readFile(paths.secretMasterKey, 'utf8');
      const key = Buffer.from(raw.trim(), 'hex');
      if (key.length !== 32) throw new Error('master.key must contain 64 hex characters');
      return key;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const key = crypto.randomBytes(32);
      await fsp.writeFile(paths.secretMasterKey, `${key.toString('hex')}\n`, { mode: 0o600 });
      await fsp.chmod(paths.secretMasterKey, 0o600);
      console.log('[secrets] generated a local encryption key in the data directory');
      return key;
    }
  })();
  try {
    masterKey = await masterKeyPromise;
    return masterKey;
  } finally {
    masterKeyPromise = null;
  }
}

function key(): Buffer {
  if (!masterKey) throw new Error('Secret master key has not been initialized');
  return masterKey;
}

export function encryptValue(value: string): string {
  return encryptSecretValue(value, key());
}

export function decryptValue(encoded: string): string {
  return decryptSecretValue(encoded, key());
}

export function secretTokenForThread(threadId: string): string {
  return deriveThreadToken(key(), threadId);
}

export function verifySecretToken(token: string): string | null {
  return verifyThreadToken(key(), token);
}
