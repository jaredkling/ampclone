/**
 * Types shared between the server and the web client.
 * Keep this package dependency-free and type-only.
 */

export type VmState =
  | 'new'
  | 'provisioning'
  | 'starting'
  | 'running'
  | 'suspending'
  | 'suspended'
  | 'stopped'
  | 'error';

export interface Thread {
  id: string;
  slug: string;
  title: string;
  model: string;
  workdir: string;
  vmState: VmState;
  vmError: string | null;
  sshPort: number | null;
  vcpu: number;
  ramMb: number;
  createdAt: number;
  updatedAt: number;
  lastActivityAt: number;
  cost: number;
  promptTokens: number;
  completionTokens: number;
  messageCount: number;
  diskBytes: number;
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** A message in the shape Klamp persists for its agent. */
export interface ChatPayload {
  role: MessageRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ChatMessage {
  id: string;
  threadId: string;
  role: MessageRole;
  payload: ChatPayload;
  runId: string | null;
  createdAt: number;
  meta?: {
    reasoning?: string;
    cost?: number;
    model?: string;
    ok?: boolean;
  };
}

export type RunStatus = 'running' | 'done' | 'error' | 'cancelled';

export interface Run {
  id: string;
  threadId: string;
  threadTitle?: string;
  status: RunStatus;
  model: string;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  cost: number;
  promptTokens: number;
  completionTokens: number;
}

export interface ToolStep {
  toolCallId: string;
  name: string;
  args: string;
  output?: string;
  ok?: boolean;
  startedAt: number;
  endedAt?: number;
}

/** In-memory snapshot of the currently running agent turn. */
export interface ActiveRun {
  runId: string;
  threadId: string;
  startedAt: number;
  content: string;
  reasoning: string;
  steps: ToolStep[];
}

export interface Artifact {
  id: string;
  threadId: string;
  threadTitle: string;
  name: string;
  description: string;
  mime: string;
  size: number;
  createdAt: number;
  updatedAt: number;
  version: number;
  versionCount: number;
  url: string;
}

export interface ArtifactVersion {
  id: string;
  artifactId: string;
  version: number;
  mime: string;
  size: number;
  createdAt: number;
  url: string;
}

export interface Portal {
  id: string;
  threadId: string;
  port: number;
  hostPort: number;
  name: string;
  host: string;
  url: string;
}

/** Metadata for a host-managed secret. Values are never included in list responses. */
export interface Secret {
  id: string;
  name: string;
  description: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  lastThreadId: string | null;
  lastThreadTitle: string | null;
  useCount: number;
}

export interface GitHubStatus {
  configured: boolean;
  connected: boolean;
  login: string | null;
  scopes: string[];
  tokenType: string | null;
  expiresAt: number | null;
  refreshExpiresAt: number | null;
  hasRefreshToken: boolean;
}

export interface GitHubDeviceStart {
  flowId: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

export type GitHubDevicePoll =
  | { status: 'pending'; interval: number; message: string }
  | { status: 'connected'; account: GitHubStatus }
  | { status: 'error'; error: string };

export interface SecretInput {
  name: string;
  value: string;
  description?: string;
}

export interface SecretPatch {
  name?: string;
  value?: string;
  description?: string;
}

export type SecretAuditOutcome = 'ok' | 'denied' | 'error';
export type SecretAuditActor = 'ui' | 'broker' | 'system';

export interface SecretAuditEvent {
  id: string;
  traceId: string;
  createdAt: number;
  actor: SecretAuditActor;
  action: string;
  secretName: string | null;
  threadId: string | null;
  threadTitle: string | null;
  outcome: SecretAuditOutcome;
  statusCode: number | null;
  durationMs: number | null;
  error: string | null;
  detail: string | null;
}

export interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtime: number;
  mode: number;
}

export interface DirListing {
  path: string;
  entries: FileEntry[];
}

export interface ModelInfo {
  provider?: 'chatgpt';
  id: string;
  name: string;
  contextLength: number;
  promptPrice: number;
  completionPrice: number;
  description: string;
}

export interface Settings {
  defaultModel: string;
  idleSuspendSeconds: number;
  vmVcpu: number;
  vmRamMb: number;
  portalDomain: string;
  appPort: number;
  hasOpenRouterKey: boolean;
  chatGPTPlanEnabled: boolean;
  hasChatGPTPlan: boolean;
  openRouterKeySource: 'env' | 'settings' | 'none';
  baseImageReady: boolean;
  qemuAvailable: boolean;
  secretsEnabled: boolean;
  secretsBackend: 'local' | 'openbao';
  secretCount: number;
  secretsReady: boolean;
  githubClientId: string;
}

export interface SettingsPatch {
  defaultModel?: string;
  idleSuspendSeconds?: number;
  vmVcpu?: number;
  vmRamMb?: number;
  openRouterKey?: string | null;
  githubClientId?: string;
}

export interface UsageTotals {
  cost: number;
  promptTokens: number;
  completionTokens: number;
  runs: number;
}

export interface ThreadUsage extends UsageTotals {
  threadId: string;
  title: string;
}

export interface ModelUsage extends UsageTotals {
  model: string;
}

export interface Stats {
  today: UsageTotals;
  month: UsageTotals;
  allTime: UsageTotals;
  byThread: ThreadUsage[];
  byModel: ModelUsage[];
  recentRuns: Run[];
  runningVms: number;
  totalVms: number;
  diskBytes: number;
  threads: number;
  artifacts: number;
}

export interface PortInfo {
  port: number;
  address: string;
  process?: string;
}

export interface CreateThreadInput {
  title?: string;
  model?: string;
  repository?: string;
  vcpu?: number;
  ramMb?: number;
}

export interface SendMessageInput {
  content: string;
  model?: string;
}

export interface StartRunResponse {
  runId: string;
}

export interface ApiError {
  error: string;
}

export type ServerEvent =
  | { type: 'thread.updated'; threadId: string }
  | { type: 'vm.state'; threadId: string; state: VmState; error?: string | null }
  | { type: 'message.created'; threadId: string; message: ChatMessage }
  | { type: 'run.started'; threadId: string; run: ActiveRun }
  | { type: 'run.delta'; threadId: string; runId: string; content: string }
  | { type: 'run.reasoning'; threadId: string; runId: string; content: string }
  | {
      type: 'run.tool_start';
      threadId: string;
      runId: string;
      toolCallId: string;
      name: string;
      args: string;
      startedAt: number;
    }
  | {
      type: 'run.tool_end';
      threadId: string;
      runId: string;
      toolCallId: string;
      name: string;
      output: string;
      ok: boolean;
      endedAt: number;
    }
  | {
      type: 'run.done';
      threadId: string;
      runId: string;
      status: RunStatus;
      error?: string | null;
      usage?: { promptTokens: number; completionTokens: number; cost: number };
    }
  | { type: 'portal.updated'; threadId: string }
  | { type: 'secret.updated' };
