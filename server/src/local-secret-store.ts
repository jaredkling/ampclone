import type { Secret, SecretInput, SecretPatch } from '@klamp/shared';
import {
  createSecret,
  deleteSecret,
  getSecret,
  getSecretByName,
  getSecretCiphertext,
  getSecretCiphertextByName,
  getThread,
  listSecretValuesForRedaction,
  listSecrets,
  recordSecretUse,
  updateSecret,
} from './db.js';
import {
  decryptValue,
  encryptValue,
  ensureSecretsMasterKey,
  secretTokenForThread,
  verifySecretToken,
} from './secret-crypto.js';
import type { GuestCredential, GuestSecret, SecretStore, StoreHealth } from './secret-store.js';

export class LocalSecretStore implements SecretStore {
  readonly kind = 'local' as const;
  private ready = false;

  async init(): Promise<void> {
    await ensureSecretsMasterKey();
    this.ready = true;
  }

  async list(): Promise<Secret[]> {
    return listSecrets();
  }

  async count(): Promise<number> {
    return listSecrets().length;
  }

  async get(id: string): Promise<Secret | null> {
    return getSecret(id);
  }

  async getByName(name: string): Promise<Secret | null> {
    return getSecretByName(name);
  }

  async reveal(id: string): Promise<string> {
    const ciphertext = getSecretCiphertext(id);
    if (!ciphertext) throw new Error('Secret not found');
    return decryptValue(ciphertext);
  }

  async create(input: SecretInput): Promise<Secret> {
    return createSecret({
      name: input.name,
      description: input.description?.trim() ?? '',
      valueEnc: encryptValue(input.value),
    });
  }

  async update(id: string, patch: SecretPatch): Promise<Secret | null> {
    const existing = getSecret(id);
    if (!existing) return null;
    const dbPatch: { name?: string; description?: string; valueEnc?: string } = {};
    if (patch.name !== undefined) dbPatch.name = patch.name;
    if (patch.description !== undefined) dbPatch.description = patch.description.trim();
    if (patch.value !== undefined) dbPatch.valueEnc = encryptValue(patch.value);
    return updateSecret(id, dbPatch);
  }

  async delete(id: string): Promise<boolean> {
    return Boolean(deleteSecret(id));
  }

  async valuesForRedaction(): Promise<{ name: string; value: string }[]> {
    if (!this.ready) return [];
    const values: { name: string; value: string }[] = [];
    for (const row of listSecretValuesForRedaction()) {
      try {
        values.push({ name: row.name, value: decryptValue(row.valueEnc) });
      } catch {
        // A value encrypted with a different key cannot be redacted.
      }
    }
    return values;
  }

  async issueGuestCredential(threadId: string): Promise<GuestCredential> {
    return { token: secretTokenForThread(threadId) };
  }

  async revokeGuestCredential(): Promise<void> {
    // HMAC guest tokens have no server-side state to revoke.
  }

  async validateGuestToken(token: string): Promise<{ threadId: string } | null> {
    const threadId = verifySecretToken(token);
    if (!threadId || !getThread(threadId)) return null;
    return { threadId };
  }

  async guestList(): Promise<GuestSecret[]> {
    return listSecrets().map((secret) => ({
      name: secret.name,
      description: secret.description,
      updatedAt: secret.updatedAt,
    }));
  }

  async guestGet(_token: string, name: string): Promise<string | null> {
    const ciphertext = getSecretCiphertextByName(name);
    return ciphertext ? decryptValue(ciphertext) : null;
  }

  async recordGuestUse(name: string, threadId: string): Promise<void> {
    const secret = getSecretByName(name);
    if (secret) recordSecretUse(secret.id, threadId);
  }

  async health(): Promise<StoreHealth> {
    return this.ready
      ? { ok: true }
      : { ok: false, detail: 'Local secret master key is not initialized' };
  }

  async close(): Promise<void> {
    // Nothing to close.
  }
}
