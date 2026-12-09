import fsp from 'node:fs/promises';
import type { Secret, SecretInput, SecretPatch } from '@amp/shared';
import { secretLog } from './log.js';
import type { GuestCredential, GuestSecret, SecretStore, StoreHealth } from './secret-store.js';
import { errorMessage } from './util.js';

export interface OpenBaoUsageEntry {
  lastUsedAt: number | null;
  lastThreadId: string | null;
  lastThreadTitle: string | null;
  useCount: number;
}

/**
 * Last-used metadata is non-sensitive and is kept locally even when values are
 * in OpenBao. Injecting it keeps the OpenBao client independent of SQLite for
 * unit tests.
 */
export interface OpenBaoUsage {
  list(): Array<OpenBaoUsageEntry & { name: string }>;
  get(name: string): OpenBaoUsageEntry | null;
  record(name: string, threadId: string): void;
  delete(name: string): void;
  rename(from: string, to: string): void;
}

type FetchFn = typeof fetch;

export interface OpenBaoOptions {
  addr: string;
  token?: string;
  tokenFile?: string;
  mount: string;
  guestRole: string;
  guestPolicy: string;
  namespace?: string;
  /** Renew the app token at this interval; 0 disables the timer. */
  appTokenRenewMs?: number;
  /** How long decrypted values may be cached for output redaction. */
  valueCacheTtlMs?: number;
  /** Optional local usage metadata adapter (SQLite in production). */
  usage?: OpenBaoUsage;
  /** Injectable for tests. */
  fetchImpl?: FetchFn;
}

export class OpenBaoError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'OpenBaoError';
    this.status = status;
  }
}

type Json = Record<string, unknown>;
type Metadata = {
  created_time?: string;
  updated_time?: string;
  custom_metadata?: Record<string, string> | null;
};

function parseTime(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function descriptionOf(meta: Metadata | null): string {
  const description = meta?.custom_metadata?.description;
  return typeof description === 'string' ? description : '';
}

export class OpenBaoStore implements SecretStore {
  readonly kind = 'openbao' as const;

  private readonly addr: string;
  private readonly mount: string;
  private readonly guestRole: string;
  private readonly guestPolicy: string;
  private readonly namespace: string;
  private readonly tokenFile: string;
  private readonly renewMs: number;
  private readonly valueCacheTtlMs: number;
  private readonly fetchImpl: FetchFn;
  private readonly usage?: OpenBaoUsage;

  private token: string;
  private renewTimer: NodeJS.Timeout | null = null;
  private valueCache = new Map<string, string>();
  private valueCacheAt = 0;

  constructor(opts: OpenBaoOptions) {
    this.addr = opts.addr.replace(/\/+$/, '');
    this.token = (opts.token ?? '').trim();
    this.tokenFile = (opts.tokenFile ?? '').trim();
    this.mount = opts.mount;
    this.guestRole = opts.guestRole;
    this.guestPolicy = opts.guestPolicy;
    this.namespace = opts.namespace ?? '';
    this.renewMs = opts.appTokenRenewMs ?? 6 * 3600 * 1000;
    this.valueCacheTtlMs = opts.valueCacheTtlMs ?? 12_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.usage = opts.usage;
  }

  async init(): Promise<void> {
    if (!this.token && this.tokenFile) {
      try {
        this.token = (await fsp.readFile(this.tokenFile, 'utf8')).trim();
      } catch (err) {
        throw new Error(
          `Cannot read OPENBAO_TOKEN_FILE ${this.tokenFile}: ${errorMessage(err)}`,
        );
      }
    }
    if (!this.token) {
      throw new Error(
        'OpenBao backend selected but no app token is configured ' +
          '(set OPENBAO_TOKEN or OPENBAO_TOKEN_FILE)',
      );
    }
    // Validate reachability/policy now, but do not make app startup fail if
    // OpenBao is temporarily sealed or unreachable. The store is still usable
    // for later requests, and health() starts the renewal timer once it is up.
    try {
      await this.lookupSelf(this.token, 3000);
      this.startRenewal();
    } catch (err) {
      throw new Error(`OpenBao is not ready: ${errorMessage(err)}`);
    }
  }

  private async request<T = Json>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 15_000,
  ): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (token) headers['x-vault-token'] = token;
    if (this.namespace) headers['x-vault-namespace'] = this.namespace;
    if (body !== undefined) headers['content-type'] = 'application/json';

    const started = Date.now();
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.addr}/v1${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      secretLog.warn(
        { method, path, durationMs: Date.now() - started, error: errorMessage(err) },
        'OpenBao request failed',
      );
      throw new OpenBaoError(`Cannot reach OpenBao at ${this.addr}: ${errorMessage(err)}`);
    }

    const text = await response.text();
    let json: Json = {};
    if (text) {
      try {
        json = JSON.parse(text) as Json;
      } catch {
        json = { raw: text };
      }
    }
    if (!response.ok) {
      const errors = json.errors;
      const message = Array.isArray(errors)
        ? errors.join('; ')
        : typeof errors === 'string'
          ? errors
          : text.slice(0, 300) || `OpenBao HTTP ${response.status}`;
      const requestLog = response.status >= 500 ? secretLog.warn : secretLog.debug;
      requestLog(
        {
          method,
          path,
          status: response.status,
          durationMs: Date.now() - started,
          error: message,
        },
        'OpenBao request error',
      );
      throw new OpenBaoError(message, response.status);
    }
    secretLog.debug(
      { method, path, status: response.status, durationMs: Date.now() - started },
      'OpenBao request',
    );
    return json as T;
  }

  private async lookupSelf(token: string, timeoutMs = 15_000): Promise<Json> {
    const body = await this.request<Json>(
      token,
      'GET',
      '/auth/token/lookup-self',
      undefined,
      timeoutMs,
    );
    return (body.data as Json | undefined) ?? {};
  }

  private async renewSelf(token: string): Promise<void> {
    await this.request(token, 'POST', '/auth/token/renew-self', {});
  }

  private startRenewal(): void {
    if (this.renewTimer || this.renewMs <= 0) return;
    this.renewTimer = setInterval(() => {
      void this.renewSelf(this.token)
        .then(() => secretLog.debug('OpenBao app token renewed'))
        .catch((err) =>
          secretLog.warn(
            { error: errorMessage(err) },
            'could not renew OpenBao app token',
          ),
        );
    }, this.renewMs);
    this.renewTimer.unref();
  }

  private async listKeys(token: string, timeoutMs = 15_000): Promise<string[]> {
    try {
      const body = await this.request<Json>(
        token,
        'GET',
        `/${encodeURIComponent(this.mount)}/metadata?list=true`,
        undefined,
        timeoutMs,
      );
      const data = body.data as Json | undefined;
      const keys = data?.keys;
      return Array.isArray(keys)
        ? keys.filter((key): key is string => typeof key === 'string' && !key.endsWith('/'))
        : [];
    } catch (err) {
      if (err instanceof OpenBaoError && err.status === 404) return [];
      throw err;
    }
  }

  private async metadata(token: string, name: string): Promise<Metadata | null> {
    try {
      const body = await this.request<Json>(
        token,
        'GET',
        `/${encodeURIComponent(this.mount)}/metadata/${encodeURIComponent(name)}`,
      );
      return (body.data as Metadata | undefined) ?? null;
    } catch (err) {
      if (err instanceof OpenBaoError && err.status === 404) return null;
      throw err;
    }
  }

  private async readValue(token: string, name: string): Promise<string | null> {
    try {
      const body = await this.request<Json>(
        token,
        'GET',
        `/${encodeURIComponent(this.mount)}/data/${encodeURIComponent(name)}`,
      );
      const data = body.data as Json | undefined;
      const values = data?.data as Json | undefined;
      const value = values?.value;
      if (value === undefined || value === null) return null;
      return typeof value === 'string' ? value : String(value);
    } catch (err) {
      if (err instanceof OpenBaoError && err.status === 404) return null;
      throw err;
    }
  }

  private async writeValue(
    token: string,
    name: string,
    value: string,
    description: string,
  ): Promise<void> {
    await this.request(
      token,
      'POST',
      `/${encodeURIComponent(this.mount)}/data/${encodeURIComponent(name)}`,
      { data: { value } },
    );
    // KV v2 stores custom metadata on the metadata endpoint, not in the data
    // payload, so set it after the value write.
    await this.updateMetadata(token, name, description);
  }

  private async updateMetadata(
    token: string,
    name: string,
    description: string,
  ): Promise<void> {
    await this.request(
      token,
      'POST',
      `/${encodeURIComponent(this.mount)}/metadata/${encodeURIComponent(name)}`,
      { custom_metadata: { description } },
    );
  }

  private async deleteMetadata(token: string, name: string): Promise<boolean> {
    try {
      await this.request(
        token,
        'DELETE',
        `/${encodeURIComponent(this.mount)}/metadata/${encodeURIComponent(name)}`,
      );
      return true;
    } catch (err) {
      if (err instanceof OpenBaoError && err.status === 404) return false;
      throw err;
    }
  }

  private toSecret(name: string, meta: Metadata, usageMap: Map<string, OpenBaoUsageEntry>): Secret {
    const usage = usageMap.get(name);
    const createdAt = parseTime(meta.created_time);
    const updatedAt = parseTime(meta.updated_time);
    return {
      id: name,
      name,
      description: descriptionOf(meta),
      createdAt: createdAt ?? updatedAt ?? Date.now(),
      updatedAt: updatedAt ?? createdAt ?? Date.now(),
      lastUsedAt: usage?.lastUsedAt ?? null,
      lastThreadId: usage?.lastThreadId ?? null,
      lastThreadTitle: usage?.lastThreadTitle ?? null,
      useCount: usage?.useCount ?? 0,
    };
  }

  private invalidateValueCache(): void {
    this.valueCache = new Map();
    this.valueCacheAt = 0;
  }

  async list(): Promise<Secret[]> {
    const keys = await this.listKeys(this.token);
    const usageMap = new Map(
      (this.usage?.list() ?? []).map((usage) => [usage.name, usage]),
    );
    const secrets = await Promise.all(
      keys.map(async (name) => {
        const meta = await this.metadata(this.token, name);
        return meta ? this.toSecret(name, meta, usageMap) : null;
      }),
    );
    return secrets
      .filter((secret): secret is Secret => secret !== null)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async count(): Promise<number> {
    return (await this.listKeys(this.token, 3000)).length;
  }

  async get(id: string): Promise<Secret | null> {
    const meta = await this.metadata(this.token, id);
    if (!meta) return null;
    const usage = this.usage?.get(id) ?? null;
    const usageMap = new Map<string, OpenBaoUsageEntry>();
    if (usage) usageMap.set(id, usage);
    return this.toSecret(id, meta, usageMap);
  }

  async getByName(name: string): Promise<Secret | null> {
    return this.get(name);
  }

  async reveal(id: string): Promise<string> {
    const value = await this.readValue(this.token, id);
    if (value === null) throw new OpenBaoError(`Secret "${id}" not found`, 404);
    return value;
  }

  async create(input: SecretInput): Promise<Secret> {
    if (await this.metadata(this.token, input.name)) {
      throw new OpenBaoError(`A secret named "${input.name}" already exists`, 409);
    }
    await this.writeValue(
      this.token,
      input.name,
      input.value,
      input.description?.trim() ?? '',
    );
    this.invalidateValueCache();
    const secret = await this.get(input.name);
    if (!secret) throw new OpenBaoError('Secret was written but could not be read back');
    return secret;
  }

  async update(id: string, patch: SecretPatch): Promise<Secret | null> {
    const existing = await this.get(id);
    if (!existing) return null;

    const target = patch.name ?? id;
    const description =
      patch.description !== undefined ? patch.description.trim() : existing.description;
    let value: string | null | undefined = patch.value;

    if (target !== id && value === undefined) {
      value = await this.readValue(this.token, id);
      if (value === null) throw new OpenBaoError(`Secret "${id}" not found`, 404);
    }

    if (value !== undefined && value !== null) {
      await this.writeValue(this.token, target, value, description);
      if (target !== id) {
        await this.deleteMetadata(this.token, id);
        this.usage?.rename(id, target);
      }
    } else if (description !== existing.description) {
      await this.updateMetadata(this.token, target, description);
    }

    this.invalidateValueCache();
    return this.get(target);
  }

  async delete(id: string): Promise<boolean> {
    const removed = await this.deleteMetadata(this.token, id);
    if (removed) {
      this.usage?.delete(id);
      this.invalidateValueCache();
    }
    return removed;
  }

  async valuesForRedaction(): Promise<{ name: string; value: string }[]> {
    const cached = [...this.valueCache.entries()].map(([name, value]) => ({ name, value }));
    if (this.valueCacheAt && Date.now() - this.valueCacheAt < this.valueCacheTtlMs) {
      return cached;
    }
    try {
      const keys = await this.listKeys(this.token);
      const next = new Map<string, string>();
      await Promise.all(
        keys.map(async (name) => {
          const value = await this.readValue(this.token, name);
          if (value !== null) next.set(name, value);
        }),
      );
      this.valueCache = next;
      this.valueCacheAt = Date.now();
      return [...next.entries()].map(([name, value]) => ({ name, value }));
    } catch {
      return cached;
    }
  }

  async issueGuestCredential(threadId: string): Promise<GuestCredential> {
    const body = await this.request<Json>(
      this.token,
      'POST',
      `/auth/token/create/${encodeURIComponent(this.guestRole)}`,
      {
        meta: { thread_id: threadId },
        display_name: `ampclone-${threadId}`,
      },
    );
    const auth = body.auth as Json | undefined;
    const token = auth?.client_token;
    if (typeof token !== 'string' || !token) {
      throw new OpenBaoError('OpenBao did not return a guest token');
    }
    const accessor = typeof auth?.accessor === 'string' ? auth.accessor : undefined;

    // Verify the role produced a read-only guest token for this thread before
    // installing it in the VM. If the role is misconfigured, revoke and fail.
    try {
      const info = await this.lookupSelf(token);
      const meta = info.meta as Json | undefined;
      const policies = info.policies;
      if (
        meta?.thread_id !== threadId ||
        !Array.isArray(policies) ||
        !policies.includes(this.guestPolicy)
      ) {
        throw new OpenBaoError('OpenBao guest token has unexpected policy/metadata');
      }
    } catch (err) {
      if (accessor) {
        await this.revokeGuestCredential(accessor).catch(() => undefined);
      }
      throw err;
    }

    return { token, accessor };
  }

  async revokeGuestCredential(accessor: string): Promise<void> {
    if (!accessor) return;
    try {
      await this.request(this.token, 'POST', '/auth/token/revoke-accessor', { accessor });
    } catch (err) {
      if (err instanceof OpenBaoError && err.status === 404) return;
      throw err;
    }
  }

  async validateGuestToken(token: string): Promise<{ threadId: string } | null> {
    let data: Json;
    try {
      data = await this.lookupSelf(token);
    } catch (err) {
      if (
        err instanceof OpenBaoError &&
        (err.status === 403 || err.status === 401 || err.status === 404)
      ) {
        return null;
      }
      throw err;
    }
    const policies = data.policies;
    if (
      !Array.isArray(policies) ||
      !policies.some((policy) => policy === this.guestPolicy)
    ) {
      return null;
    }

    const meta = data.meta as Json | undefined;
    const threadId = meta?.thread_id;
    if (typeof threadId !== 'string' || !threadId) return null;

    const ttl = Number(data.ttl ?? 0);
    const period = Number(data.period ?? data.token_period ?? 0);
    const renewable = data.renewable === true;
    if (renewable && ttl > 0 && ttl < Math.max(3600, period > 0 ? period / 2 : 43_200)) {
      await this.renewSelf(token).catch(() => undefined);
    }
    return { threadId };
  }

  async guestList(token: string): Promise<GuestSecret[]> {
    const keys = await this.listKeys(token);
    const secrets: GuestSecret[] = [];
    for (const name of keys) {
      let meta: Metadata | null = null;
      try {
        meta = await this.metadata(token, name);
      } catch {
        // A guest may be allowed to list keys but not read a particular
        // metadata path; still return the name.
      }
      secrets.push({
        name,
        description: descriptionOf(meta),
        updatedAt: parseTime(meta?.updated_time) ?? undefined,
      });
    }
    return secrets;
  }

  async guestGet(token: string, name: string): Promise<string | null> {
    const value = await this.readValue(token, name);
    if (value !== null && this.valueCache.size > 0) {
      this.valueCache.set(name, value);
    }
    return value;
  }

  async recordGuestUse(name: string, threadId: string): Promise<void> {
    this.usage?.record(name, threadId);
  }

  async health(): Promise<StoreHealth> {
    if (!this.token) {
      return {
        ok: false,
        detail:
          'No OpenBao app token configured (set OPENBAO_TOKEN or OPENBAO_TOKEN_FILE)',
      };
    }
    try {
      await this.lookupSelf(this.token, 3000);
      this.startRenewal();
      return { ok: true };
    } catch (err) {
      return { ok: false, detail: errorMessage(err) };
    }
  }

  async close(): Promise<void> {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }
}
