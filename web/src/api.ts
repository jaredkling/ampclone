import type {
  Artifact,
  ArtifactVersion,
  ChatMessage,
  CreateThreadInput,
  DirListing,
  GitHubDevicePoll,
  GitHubDeviceStart,
  GitHubStatus,
  ModelInfo,
  Portal,
  PortInfo,
  Secret,
  SecretAuditEvent,
  SecretInput,
  SecretPatch,
  SendMessageInput,
  Settings,
  SettingsPatch,
  StartRunResponse,
  Stats,
  Thread,
  ActiveRun,
} from '@klamp/shared';

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: {
      ...(init.body && typeof init.body === 'string'
        ? { 'Content-Type': 'application/json' }
        : {}),
      ...init.headers,
    },
  });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }
  if (res.status === 204) return undefined as T;
  const type = res.headers.get('content-type') ?? '';
  if (!type.includes('application/json')) return (await res.text()) as T;
  return (await res.json()) as T;
}

export const api = {
  threads: () => request<Thread[]>('/api/threads'),
  thread: (id: string) =>
    request<{ thread: Thread; messages: ChatMessage[]; run: ActiveRun | null }>(
      `/api/threads/${id}`,
    ),
  createThread: (input: CreateThreadInput) =>
    request<Thread>('/api/threads', { method: 'POST', body: JSON.stringify(input) }),
  updateThread: (id: string, patch: { title?: string; model?: string }) =>
    request<Thread>(`/api/threads/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteThread: (id: string) => request<{ ok: true }>(`/api/threads/${id}`, { method: 'DELETE' }),
  startThread: (id: string) => request<Thread>(`/api/threads/${id}/start`, { method: 'POST' }),
  suspendThread: (id: string) => request<Thread>(`/api/threads/${id}/suspend`, { method: 'POST' }),
  shutdownThread: (id: string) => request<Thread>(`/api/threads/${id}/shutdown`, { method: 'POST' }),
  resetThread: (id: string) => request<Thread>(`/api/threads/${id}/reset`, { method: 'POST' }),
  sendMessage: (id: string, input: SendMessageInput) =>
    request<StartRunResponse & { message: ChatMessage }>(`/api/threads/${id}/messages`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  stopRun: (id: string) => request<{ stopped: boolean }>(`/api/threads/${id}/stop`, { method: 'POST' }),
  activeRun: (id: string) => request<{ run: ActiveRun | null }>(`/api/threads/${id}/run`),

  listFiles: (id: string, path: string) =>
    request<DirListing>(`/api/threads/${id}/files?path=${encodeURIComponent(path)}`),
  fileText: (id: string, path: string) =>
    request<{ content: string; size: number; mtime: number }>(
      `/api/threads/${id}/file-text?path=${encodeURIComponent(path)}`,
    ),
  writeFile: (id: string, path: string, content: string) =>
    request<{ ok: true; path: string; size: number }>(
      `/api/threads/${id}/file?path=${encodeURIComponent(path)}`,
      { method: 'PUT', body: content, headers: { 'Content-Type': 'text/plain' } },
    ),
  uploadFile: (id: string, path: string, data: ArrayBuffer) =>
    request<{ ok: true }>(`/api/threads/${id}/file?path=${encodeURIComponent(path)}`, {
      method: 'PUT',
      body: data,
      headers: { 'Content-Type': 'application/octet-stream' },
    }),
  deleteFile: (id: string, path: string, recursive = false) =>
    request<{ ok: true }>(
      `/api/threads/${id}/file?path=${encodeURIComponent(path)}${recursive ? '&recursive=1' : ''}`,
      { method: 'DELETE' },
    ),
  mkdir: (id: string, path: string) =>
    request<{ ok: true }>(`/api/threads/${id}/mkdir`, {
      method: 'POST',
      body: JSON.stringify({ path }),
    }),
  rename: (id: string, from: string, to: string) =>
    request<{ ok: true }>(`/api/threads/${id}/rename`, {
      method: 'POST',
      body: JSON.stringify({ from, to }),
    }),
  fileUrl: (id: string, path: string, download = false) =>
    `/api/threads/${id}/file?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`,

  artifacts: (threadId?: string) =>
    request<Artifact[]>(`/api/artifacts${threadId ? `?threadId=${threadId}` : ''}`),
  artifactFromVm: (
    id: string,
    input: { path: string; name?: string; description?: string },
  ) =>
    request<Artifact>(`/api/threads/${id}/artifacts/from-vm`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  uploadArtifact: (id: string, file: File, description = '') =>
    request<Artifact>(
      `/api/threads/${id}/artifacts/upload?name=${encodeURIComponent(file.name)}&description=${encodeURIComponent(description)}`,
      {
        method: 'PUT',
        body: file,
        headers: { 'Content-Type': 'application/octet-stream' },
      },
    ),
  deleteArtifact: (id: string) => request<{ ok: true }>(`/api/artifacts/${id}`, { method: 'DELETE' }),
  artifactVersions: (id: string) =>
    request<ArtifactVersion[]>(`/api/artifacts/${id}/versions`),
  artifactUrl: (id: string, download = false, version?: number) => {
    const params = new URLSearchParams();
    if (download) params.set('download', '1');
    if (version) params.set('version', String(version));
    const query = params.toString();
    return `/api/artifacts/${id}/raw${query ? `?${query}` : ''}`;
  },

  portals: (id: string) => request<Portal[]>(`/api/threads/${id}/portals`),
  createPortal: (id: string, input: { port: number; name?: string }) =>
    request<Portal>(`/api/threads/${id}/portals`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deletePortal: (id: string, portalId: string) =>
    request<{ ok: true }>(`/api/threads/${id}/portals/${portalId}`, { method: 'DELETE' }),
  ports: (id: string) => request<{ ports: PortInfo[] }>(`/api/threads/${id}/ports`),

  secrets: () => request<Secret[]>('/api/secrets'),
  createSecret: (input: SecretInput) =>
    request<Secret>('/api/secrets', { method: 'POST', body: JSON.stringify(input) }),
  updateSecret: (id: string, patch: SecretPatch) =>
    request<Secret>(`/api/secrets/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  revealSecret: (id: string) =>
    request<{ value: string }>(`/api/secrets/${id}/reveal`, { method: 'POST' }),
  deleteSecret: (id: string) =>
    request<{ ok: true }>(`/api/secrets/${id}`, { method: 'DELETE' }),
  secretAudit: (limit = 50) =>
    request<SecretAuditEvent[]>(`/api/secret-audit?limit=${limit}`),

  githubStatus: () => request<GitHubStatus>('/api/github/status'),
  githubDeviceStart: () =>
    request<GitHubDeviceStart>('/api/github/device/start', { method: 'POST' }),
  githubDevicePoll: (flowId: string) =>
    request<GitHubDevicePoll>('/api/github/device/poll', {
      method: 'POST',
      body: JSON.stringify({ flowId }),
    }),
  githubDisconnect: () =>
    request<{ ok: true }>('/api/github/disconnect', { method: 'POST' }),

  settings: () => request<Settings>('/api/settings'),
  updateSettings: (patch: SettingsPatch) =>
    request<Settings>('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  testKey: (key?: string) =>
    request<{ ok: boolean; message: string }>('/api/settings/test-key', {
      method: 'POST',
      body: JSON.stringify({ key }),
    }),
  models: () => request<ModelInfo[]>('/api/models'),
  refreshModels: () => request<ModelInfo[]>('/api/models?refresh=1'),
  stats: () => request<Stats>('/api/stats'),
};
