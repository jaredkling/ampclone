import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';

export const CHATGPT_API = 'https://api.openai.com/v1';
const TOKEN_ENDPOINT = 'https://auth.openai.com/api/accounts/oauth/token';
const CONNECTION_ERROR = 'ChatGPT plan is not connected. Run the host setup described in Settings.';

interface Credentials {
  client_id: string;
  access_token: string;
  refresh_token: string;
  scopes: string[];
  expires_at: number;
}

function valid(record: unknown): record is Credentials {
  if (!record || typeof record !== 'object') return false;
  const v = record as Credentials;
  return typeof v.client_id === 'string' && /^oaiapp_[\w-]+$/.test(v.client_id)
    && typeof v.access_token === 'string' && Boolean(v.access_token.trim())
    && typeof v.refresh_token === 'string' && Boolean(v.refresh_token.trim())
    && Array.isArray(v.scopes) && v.scopes.includes('chatgpt.tokens.use.direct')
    && v.scopes.includes('resource.invoke') && Number.isFinite(v.expires_at);
}

export class ChatGPTCredentials {
  private refresh: Promise<Credentials> | undefined;
  constructor(private readonly file: string, private readonly request: typeof fetch = fetch) {}

  private async read(): Promise<Credentials> {
    try {
      const uid = process.getuid?.();
      const dir = await fs.lstat(path.dirname(this.file));
      if (!dir.isDirectory() || (dir.mode & 0o077) !== 0 || (uid !== undefined && dir.uid !== uid)) {
        throw new Error('Unprotected storage');
      }
      const handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (uid !== undefined && stat.uid !== uid) || stat.size > 64_000) {
          throw new Error('Unprotected credentials');
        }
        const data: unknown = JSON.parse(await handle.readFile('utf8'));
        if (!valid(data)) throw new Error('Invalid credentials');
        return data;
      } finally {
        await handle.close();
      }
    } catch {
      throw new Error(CONNECTION_ERROR);
    }
  }

  async configured(): Promise<boolean> {
    return this.read().then(() => true, () => false);
  }

  async getAccessToken(): Promise<string> {
    const record = await this.read();
    if (record.expires_at > Date.now() + 60_000) return record.access_token;
    this.refresh ??= this.refreshSession().finally(() => { this.refresh = undefined; });
    return (await this.refresh).access_token;
  }

  private async refreshSession(): Promise<Credentials> {
    // Re-read in case a concurrent call already rotated the token.
    const current = await this.read();
    if (current.expires_at > Date.now() + 60_000) return current;
    let response: Response;
    try {
      response = await this.request(TOKEN_ENDPOINT, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20_000),
        body: new URLSearchParams({
          grant_type: 'refresh_token', client_id: current.client_id,
          refresh_token: current.refresh_token, resource: CHATGPT_API,
        }),
      });
    } catch {
      throw new Error('Could not reach OpenAI to renew ChatGPT plan access.');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(response.status === 400 || response.status === 401
        ? 'ChatGPT plan access needs a new sign-in. See Settings.'
        : 'Could not renew ChatGPT plan access. Try again later.');
    }
    const data = await response.json().catch(() => null) as {
      expires_in?: unknown; token_type?: unknown; access_token?: unknown; refresh_token?: unknown; scope?: unknown;
    } | null;
    if (!data || typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0
        || (data.token_type !== undefined && (typeof data.token_type !== 'string' || data.token_type.toLowerCase() !== 'bearer'))) {
      throw new Error('OpenAI returned an invalid ChatGPT plan renewal.');
    }
    const updated = {
      ...current, access_token: data.access_token,
      refresh_token: data.refresh_token ?? current.refresh_token,
      scopes: typeof data.scope === 'string' ? data.scope.split(/\s+/) : current.scopes,
      expires_at: Date.now() + data.expires_in * 1000,
    };
    if (!valid(updated)) throw new Error('ChatGPT plan permission was not granted. See Settings.');
    const temp = this.file + '.' + randomUUID();
    try {
      await fs.writeFile(temp, JSON.stringify(updated), { mode: 0o600, flag: 'wx' });
      await fs.rename(temp, this.file);
    } catch {
      throw new Error('Could not save renewed ChatGPT credentials in protected host storage.');
    } finally {
      await fs.unlink(temp).catch(() => {});
    }
    return updated;
  }
}

export const chatGPTCredentials = new ChatGPTCredentials(path.join(config.dataDir, 'chatgpt', 'session.json'));
export const hasChatGPTPlan = () => config.chatGPTPlanEnabled ? chatGPTCredentials.configured() : Promise.resolve(false);
