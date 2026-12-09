import type { Secret, SecretInput, SecretPatch } from '@amp/shared';

export interface GuestCredential {
  token: string;
  accessor?: string;
}

export interface GuestSecret {
  name: string;
  description: string;
  updatedAt?: number;
}

export interface StoreHealth {
  ok: boolean;
  detail?: string;
}

/**
 * The secret store is the boundary between Ampclone and the selected secret
 * backend. Local mode keeps values in SQLite with AES-GCM; OpenBao mode stores
 * values in KV v2 and uses OpenBao tokens for guest access.
 */
export interface SecretStore {
  readonly kind: 'local' | 'openbao';

  init(): Promise<void>;
  list(): Promise<Secret[]>;
  count(): Promise<number>;
  get(id: string): Promise<Secret | null>;
  getByName(name: string): Promise<Secret | null>;
  reveal(id: string): Promise<string>;

  create(input: SecretInput): Promise<Secret>;
  update(id: string, patch: SecretPatch): Promise<Secret | null>;
  delete(id: string): Promise<boolean>;

  valuesForRedaction(): Promise<{ name: string; value: string }[]>;

  issueGuestCredential(threadId: string): Promise<GuestCredential>;
  revokeGuestCredential(accessor: string): Promise<void>;
  validateGuestToken(token: string): Promise<{ threadId: string } | null>;
  guestList(token: string): Promise<GuestSecret[]>;
  guestGet(token: string, name: string): Promise<string | null>;
  recordGuestUse(name: string, threadId: string): Promise<void>;

  health(): Promise<StoreHealth>;
  close(): Promise<void>;
}
