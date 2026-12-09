import crypto from 'node:crypto';
import type {
  GitHubDevicePoll,
  GitHubDeviceStart,
  GitHubStatus,
} from '@klamp/shared';
import { config } from './config.js';
import { deleteSetting, getSetting, setSetting } from './db.js';
import { log, secretLog } from './log.js';
import { auditSecretAccess } from './secret-audit.js';
import { INTERNAL_SECRET_PREFIX } from './secret-core.js';
import { getSecretStore } from './store.js';
import { currentTrace, withTrace, type TraceActor } from './trace.js';
import { errorMessage } from './util.js';

const ACCESS_SECRET = 'github_token';
const REFRESH_SECRET = `${INTERNAL_SECRET_PREFIX}github_refresh_token`;
const LEGACY_REFRESH_SECRET = '_amp_github_refresh_token';
const AUTH_SETTING = 'github_auth';
const CLIENT_ID_SETTING = 'github_client_id';

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

export interface GitHubAuthRecord {
  login: string | null;
  scopes: string[];
  tokenType: string;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  connectedAt: number;
}

interface DeviceFlow {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresAt: number;
  interval: number;
  status: 'pending' | 'connected' | 'error';
  message: string;
  error?: string;
  account?: GitHubStatus;
  traceId?: string;
  actor: TraceActor;
  timer?: NodeJS.Timeout;
  cleanupTimer?: NodeJS.Timeout;
  polling?: boolean;
}

export class GitHubAuthError extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = 'GitHubAuthError';
    this.status = status;
  }
}

const flows = new Map<string, DeviceFlow>();
let refreshTimer: NodeJS.Timeout | null = null;

export function getGitHubClientId(): string {
  return (getSetting(CLIENT_ID_SETTING) ?? '').trim() || config.github.clientIdEnv.trim();
}

export function setGitHubClientId(clientId: string): void {
  const value = clientId.trim();
  if (value) setSetting(CLIENT_ID_SETTING, value);
  else deleteSetting(CLIENT_ID_SETTING);
}

function readAuth(): GitHubAuthRecord | null {
  const raw = getSetting(AUTH_SETTING);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as GitHubAuthRecord;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      login: typeof parsed.login === 'string' ? parsed.login : null,
      scopes: Array.isArray(parsed.scopes) ? parsed.scopes.filter((s) => typeof s === 'string') : [],
      tokenType: typeof parsed.tokenType === 'string' ? parsed.tokenType : 'bearer',
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : null,
      refreshExpiresAt:
        typeof parsed.refreshExpiresAt === 'number' ? parsed.refreshExpiresAt : null,
      connectedAt: typeof parsed.connectedAt === 'number' ? parsed.connectedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writeAuth(record: GitHubAuthRecord): void {
  setSetting(AUTH_SETTING, JSON.stringify(record));
}

async function upsertSecret(name: string, value: string, description: string): Promise<void> {
  const store = getSecretStore();
  const existing = await store.getByName(name);
  if (existing) {
    await store.update(existing.id, { value, description });
  } else {
    await store.create({ name, value, description });
  }
}

async function removeSecret(name: string): Promise<void> {
  const store = getSecretStore();
  const existing = await store.getByName(name);
  if (existing) await store.delete(existing.id);
}

/** Read the refresh token, falling back to the pre-rebrand secret name. */
async function getRefreshSecret(store: ReturnType<typeof getSecretStore>) {
  const current = await store.getByName(REFRESH_SECRET);
  if (current) return current;
  return store.getByName(LEGACY_REFRESH_SECRET);
}

async function saveTokens(input: {
  accessToken: string;
  refreshToken?: string | null;
  tokenType?: string | null;
  scope?: string | null;
  expiresIn?: number | null;
  refreshExpiresIn?: number | null;
  login: string | null;
}): Promise<GitHubStatus> {
  await upsertSecret(
    ACCESS_SECRET,
    input.accessToken,
    'GitHub OAuth access token (managed by Klamp)',
  );
  if (input.refreshToken) {
    await upsertSecret(
      REFRESH_SECRET,
      input.refreshToken,
      'GitHub OAuth refresh token (internal; do not edit)',
    );
    await removeSecret(LEGACY_REFRESH_SECRET);
  } else {
    await removeSecret(REFRESH_SECRET);
    await removeSecret(LEGACY_REFRESH_SECRET);
  }

  const now = Date.now();
  writeAuth({
    login: input.login,
    scopes: (input.scope ?? '')
      .split(/[,\s]+/)
      .map((scope) => scope.trim())
      .filter(Boolean),
    tokenType: input.tokenType || 'bearer',
    expiresAt:
      typeof input.expiresIn === 'number' && input.expiresIn > 0
        ? now + input.expiresIn * 1000
        : null,
    refreshExpiresAt:
      typeof input.refreshExpiresIn === 'number' && input.refreshExpiresIn > 0
        ? now + input.refreshExpiresIn * 1000
        : null,
    connectedAt: now,
  });
  return getGitHubStatus();
}

async function githubRequest<T>(
  url: string,
  init: RequestInit & { form?: Record<string, string> } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'user-agent': 'klamp',
    ...(init.headers as Record<string, string> | undefined),
  };
  let body = init.body;
  if (init.form) {
    body = new URLSearchParams(init.form).toString();
    headers['content-type'] = 'application/x-www-form-urlencoded';
  }
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers,
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new GitHubAuthError(`Could not reach GitHub: ${errorMessage(err)}`);
  }
  const text = await response.text();
  let json: Record<string, unknown> = {};
  if (text) {
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = { raw: text };
    }
  }
  if (!response.ok) {
    const message =
      (typeof json.error_description === 'string' && json.error_description) ||
      (typeof json.message === 'string' && json.message) ||
      (typeof json.error === 'string' && json.error) ||
      `GitHub HTTP ${response.status}`;
    throw new GitHubAuthError(message, response.status);
  }
  return json as T;
}

async function fetchLogin(accessToken: string): Promise<string | null> {
  try {
    const user = await githubRequest<{ login?: string }>(`${config.github.apiUrl}/user`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
    });
    return typeof user.login === 'string' ? user.login : null;
  } catch (err) {
    secretLog.warn({ error: errorMessage(err) }, 'could not read GitHub login');
    return null;
  }
}

function clearFlowTimers(flow: DeviceFlow): void {
  if (flow.timer) {
    clearTimeout(flow.timer);
    flow.timer = undefined;
  }
  if (flow.cleanupTimer) {
    clearTimeout(flow.cleanupTimer);
    flow.cleanupTimer = undefined;
  }
}

function scheduleFlowCleanup(flowId: string): void {
  const flow = flows.get(flowId);
  if (!flow || flow.cleanupTimer) return;
  flow.cleanupTimer = setTimeout(() => {
    clearFlowTimers(flow);
    flows.delete(flowId);
  }, 5 * 60_000);
  flow.cleanupTimer.unref();
}

function pruneFlows(): void {
  const now = Date.now();
  for (const [id, flow] of flows) {
    if (flow.expiresAt <= now && flow.status === 'pending') {
      clearFlowTimers(flow);
      flows.delete(id);
    }
  }
}

export async function startGitHubDeviceFlow(): Promise<GitHubDeviceStart> {
  const clientId = getGitHubClientId();
  if (!clientId) {
    throw new GitHubAuthError(
      'Set a GitHub OAuth App client ID first (enable Device Flow on the OAuth App).',
      400,
    );
  }
  pruneFlows();
  const json = await githubRequest<{
    device_code?: string;
    user_code?: string;
    verification_uri?: string;
    expires_in?: number;
    interval?: number;
  }>(`${config.github.baseUrl}/login/device/code`, {
    method: 'POST',
    form: {
      client_id: clientId,
      scope: config.github.scopes.replace(/,/g, ' ').replace(/\s+/g, ' ').trim(),
    },
  });
  if (!json.device_code || !json.user_code || !json.verification_uri || !json.expires_in) {
    throw new GitHubAuthError('GitHub did not return a device code');
  }
  const flowId = crypto.randomUUID();
  const interval = Math.max(1, json.interval ?? 5);
  const trace = currentTrace();
  flows.set(flowId, {
    deviceCode: json.device_code,
    userCode: json.user_code,
    verificationUri: json.verification_uri,
    expiresAt: Date.now() + json.expires_in * 1000,
    interval,
    status: 'pending',
    message: 'Waiting for GitHub authorization…',
    traceId: trace?.traceId,
    actor: trace?.actor ?? 'ui',
  });
  scheduleDevicePoll(flowId);
  secretLog.info(
    { action: 'github.device.start', scopes: config.github.scopes },
    'started GitHub device flow',
  );
  return {
    flowId,
    userCode: json.user_code,
    verificationUri: json.verification_uri,
    expiresIn: json.expires_in,
    interval,
  };
}

function failFlow(
  flowId: string,
  message: string,
  outcome: 'error' | 'denied' = 'error',
): void {
  const flow = flows.get(flowId);
  if (!flow) return;
  flow.status = 'error';
  flow.error = message;
  clearFlowTimers(flow);
  auditSecretAccess({ action: 'github.connect', outcome, error: message });
  scheduleFlowCleanup(flowId);
}

async function exchangeDeviceCode(flowId: string): Promise<void> {
  const flow = flows.get(flowId);
  if (!flow || flow.status !== 'pending' || flow.polling) return;
  if (flow.expiresAt <= Date.now()) {
    failFlow(flowId, 'The GitHub device code expired. Start again.');
    return;
  }
  const clientId = getGitHubClientId();
  if (!clientId) {
    failFlow(flowId, 'GitHub OAuth client ID is not configured.');
    return;
  }

  flow.polling = true;
  try {
    const json = await githubRequest<{
      access_token?: string;
      token_type?: string;
      scope?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
      error_description?: string;
    }>(`${config.github.baseUrl}/login/oauth/access_token`, {
      method: 'POST',
      form: {
        client_id: clientId,
        device_code: flow.deviceCode,
        grant_type: DEVICE_GRANT,
      },
    });

    if (json.error) {
      switch (json.error) {
        case 'authorization_pending':
          flow.message = 'Waiting for GitHub authorization…';
          return;
        case 'slow_down':
          flow.interval += 5;
          flow.message = 'GitHub asked us to poll more slowly…';
          if (flow.timer) {
            clearTimeout(flow.timer);
            flow.timer = undefined;
          }
          scheduleDevicePoll(flowId);
          return;
        case 'expired_token':
          failFlow(flowId, 'The GitHub device code expired. Start again.');
          return;
        case 'access_denied':
          failFlow(flowId, 'GitHub authorization was denied.', 'denied');
          return;
        default:
          failFlow(flowId, json.error_description || json.error);
          return;
      }
    }

    if (!json.access_token) {
      failFlow(flowId, 'GitHub did not return an access token.');
      return;
    }

    const login = await fetchLogin(json.access_token);
    const account = await saveTokens({
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      tokenType: json.token_type ?? null,
      scope: json.scope ?? null,
      expiresIn: json.expires_in ?? null,
      refreshExpiresIn: json.refresh_token_expires_in ?? null,
      login,
    });
    flow.status = 'connected';
    flow.account = account;
    flow.message = 'Connected';
    clearFlowTimers(flow);
    auditSecretAccess({
      action: 'github.connect',
      outcome: 'ok',
      detail: `login=${login ?? 'unknown'} scopes=${account.scopes.join(',')}`,
    });
    secretLog.info({ action: 'github.connect', login }, 'GitHub account connected');
    scheduleFlowCleanup(flowId);
  } catch (err) {
    failFlow(flowId, errorMessage(err));
  } finally {
    flow.polling = false;
  }
}

function flowState(flowId: string): GitHubDevicePoll {
  const flow = flows.get(flowId);
  if (!flow) return { status: 'error', error: 'Unknown or expired device flow.' };
  if (flow.status === 'connected' && flow.account) {
    return { status: 'connected', account: flow.account };
  }
  if (flow.status === 'error') {
    return { status: 'error', error: flow.error ?? 'GitHub authorization failed.' };
  }
  if (flow.expiresAt <= Date.now()) {
    const message = 'The GitHub device code expired. Start again.';
    failFlow(flowId, message);
    return { status: 'error', error: message };
  }
  return {
    status: 'pending',
    interval: flow.interval,
    message: flow.message,
  };
}

/**
 * The UI can poll this, and the server keeps polling independently so a closed
 * modal or navigation does not lose a successful GitHub authorization.
 */
export async function pollGitHubDeviceFlow(flowId: string): Promise<GitHubDevicePoll> {
  const flow = flows.get(flowId);
  if (!flow) return { status: 'error', error: 'Unknown or expired device flow.' };
  if (flow.status === 'pending' && !flow.polling) {
    await withTrace({ traceId: flow.traceId, actor: flow.actor }, () =>
      exchangeDeviceCode(flowId),
    );
  }
  return flowState(flowId);
}

function scheduleDevicePoll(flowId: string): void {
  const flow = flows.get(flowId);
  if (!flow || flow.status !== 'pending' || flow.timer) return;
  flow.timer = setTimeout(() => {
    flow.timer = undefined;
    void (async () => {
      const current = flows.get(flowId);
      if (!current || current.status !== 'pending') return;
      await withTrace({ traceId: current.traceId, actor: current.actor }, () =>
        exchangeDeviceCode(flowId),
      );
      scheduleDevicePoll(flowId);
    })();
  }, Math.max(2, flow.interval) * 1000);
  flow.timer.unref();
}

export function getGitHubLogin(): string | null {
  return readAuth()?.login ?? null;
}

export async function getGitHubStatus(): Promise<GitHubStatus> {
  const clientId = getGitHubClientId();
  const auth = readAuth();
  let access = null;
  let refresh = null;
  try {
    const store = getSecretStore();
    [access, refresh] = await Promise.all([
      store.getByName(ACCESS_SECRET),
      getRefreshSecret(store),
    ]);
  } catch {
    // The status endpoint should still render if the backend is down.
  }
  return {
    configured: Boolean(clientId),
    connected: Boolean(auth && access),
    login: auth?.login ?? null,
    scopes: auth?.scopes ?? [],
    tokenType: auth?.tokenType ?? null,
    expiresAt: auth?.expiresAt ?? null,
    refreshExpiresAt: auth?.refreshExpiresAt ?? null,
    hasRefreshToken: Boolean(refresh),
  };
}

export async function refreshGitHubToken(): Promise<GitHubStatus> {
  const clientId = getGitHubClientId();
  if (!clientId) throw new GitHubAuthError('GitHub OAuth client ID is not configured.', 400);
  const auth = readAuth();
  if (!auth) throw new GitHubAuthError('GitHub is not connected.', 400);
  const store = getSecretStore();
  const refreshSecret = await getRefreshSecret(store);
  if (!refreshSecret) {
    throw new GitHubAuthError('No GitHub refresh token is stored. Reconnect GitHub.', 400);
  }
  const refreshToken = await store.reveal(refreshSecret.id);
  const started = Date.now();
  try {
    const json = await githubRequest<{
      access_token?: string;
      token_type?: string;
      scope?: string;
      refresh_token?: string;
      expires_in?: number;
      refresh_token_expires_in?: number;
      error?: string;
      error_description?: string;
    }>(`${config.github.baseUrl}/login/oauth/access_token`, {
      method: 'POST',
      form: {
        client_id: clientId,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      },
    });
    if (json.error || !json.access_token) {
      throw new GitHubAuthError(
        json.error_description || json.error || 'GitHub did not return a refreshed token',
      );
    }
    const account = await saveTokens({
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? refreshToken,
      tokenType: json.token_type ?? auth.tokenType,
      scope: json.scope ?? auth.scopes.join(' '),
      expiresIn: json.expires_in ?? null,
      refreshExpiresIn: json.refresh_token_expires_in ?? null,
      login: auth.login,
    });
    auditSecretAccess({
      action: 'github.refresh',
      outcome: 'ok',
      durationMs: Date.now() - started,
      detail: `login=${auth.login ?? 'unknown'}`,
    });
    secretLog.info({ action: 'github.refresh', login: auth.login }, 'GitHub token refreshed');
    return account;
  } catch (err) {
    auditSecretAccess({
      action: 'github.refresh',
      outcome: 'error',
      durationMs: Date.now() - started,
      error: errorMessage(err),
    });
    throw err;
  }
}

/** Refresh opportunistically when the token is close to expiry. */
export async function ensureFreshGitHubToken(): Promise<void> {
  const auth = readAuth();
  if (!auth || !auth.expiresAt) return;
  const skew = config.github.refreshSkewSeconds * 1000;
  if (Date.now() < auth.expiresAt - skew) return;
  await refreshGitHubToken();
}

export async function disconnectGitHub(): Promise<void> {
  resetGitHubDeviceFlows();
  await removeSecret(ACCESS_SECRET);
  await removeSecret(REFRESH_SECRET);
  await removeSecret(LEGACY_REFRESH_SECRET);
  deleteSetting(AUTH_SETTING);
  auditSecretAccess({
    action: 'github.disconnect',
    outcome: 'ok',
    detail: 'local tokens removed',
  });
  secretLog.info('GitHub account disconnected');
}

export function startGitHubRefreshLoop(): void {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    void withTrace({ actor: 'system' }, () => ensureFreshGitHubToken()).catch((err) =>
      secretLog.warn({ error: errorMessage(err) }, 'GitHub token refresh failed'),
    );
  }, Math.max(60_000, config.github.refreshIntervalMs));
  refreshTimer.unref();
  // Refresh once at startup if the token is already near expiry.
  void withTrace({ actor: 'system' }, () => ensureFreshGitHubToken()).catch((err) =>
    log.debug({ error: errorMessage(err) }, 'GitHub startup refresh skipped'),
  );
}

export function stopGitHubRefreshLoop(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

export function resetGitHubDeviceFlows(): void {
  for (const flow of flows.values()) clearFlowTimers(flow);
  flows.clear();
}
