import type { ActiveRun, ChatPayload, RunStatus, Thread, ToolStep } from '@klamp/shared';
import { config } from './config.js';
import {
  addMessage,
  addUsage,
  createRun,
  db,
  getOpenRouterKey,
  getThread,
  listMessages,
  updateRun,
  updateThread,
} from './db.js';
import { broadcast } from './events.js';
import { chatGPT, isChatGPTModel } from './chatgpt.js';
import { hasChatGPTPlan } from './chatgpt-credentials.js';
import { chatStream, estimateCost, findModel, type ChatUsage, type ChatResult } from './openrouter.js';
import { redactSecrets } from './secrets.js';
import { TOOLS, executeTool } from './tools.js';
import { errorMessage, now, sleep, truncate } from './util.js';
import { vm } from './vm/manager.js';

const MAX_STEPS = 60;

interface ActiveRunState {
  runId: string;
  controller: AbortController;
  snapshot: ActiveRun;
  promptTokens: number;
  completionTokens: number;
  cost: number;
  model: string;
  cancelled: boolean;
}

const activeRuns = new Map<string, ActiveRunState>();

export function getActiveRun(threadId: string): ActiveRun | null {
  const active = activeRuns.get(threadId);
  if (!active) return null;
  return {
    ...active.snapshot,
    steps: active.snapshot.steps.map((step) => ({ ...step })),
  };
}

export function isThreadActive(threadId: string): boolean {
  return activeRuns.has(threadId);
}

export function activeThreadIds(): string[] {
  return [...activeRuns.keys()];
}

export function buildSystemPrompt(thread: Thread): string {
  const secretsSection = `## Secrets
- Host-managed secrets may be available at runtime, without being baked into the VM. Never print, echo, cat, or commit their values.
- List names with \`klamp-secret list\`. Fetch a value with \`klamp-secret get NAME --raw\`; prefer using it inline in a command so it is consumed without being displayed.
- Examples: \`GITHUB_TOKEN="$(klamp-secret get github_token --raw)" command ...\`, or \`curl -H "Authorization: Bearer $(klamp-secret get api_token --raw)" ...\`.
- Use \`eval "$(klamp-secret env)"\` in a single shell when a tool needs several exported variables.
- Git HTTPS credentials are wired automatically. If a secret named \`github_token\` (or \`gitlab_token\`) exists, \`git clone https://github.com/...\` and pushes use it via the \`klamp-secret git-credential\` helper.
- Values the user changes in the UI are visible to the VM on the next lookup. Tool output containing a known secret value is redacted before it reaches you.
`;

  return `You are Klamp, an autonomous software engineering agent. You work inside an isolated Linux VM dedicated to this thread.

## Environment
- Debian 12 (bookworm), x86-64, ${thread.vcpu} vCPU, ${thread.ramMb} MB RAM.
- User: \`${config.vm.sshUser}\` with passwordless sudo. You are already logged in; never ask the user to run commands.
- Workspace: \`${thread.workdir}\`. Relative paths in tools resolve from there.
- Network access is available through a host-side HTTP(S) egress proxy. \`HTTP_PROXY\`/\`HTTPS_PROXY\` are configured for shells, apt, npm, git, pip, curl, and Node (via \`NODE_USE_ENV_PROXY=1\`). Direct TCP egress and host services are blocked by design; use normal HTTP(S) tooling. Localhost addresses bypass the proxy.
- Common toolchains are preinstalled: git, Node.js 24/npm, Python 3, build-essential, ripgrep, curl, jq, Chromium, ImageMagick, tmux.
- The VM may be suspended automatically when idle. Your tools transparently wake it; this can add a short delay.

## Tools
- \`exec\` runs shell commands (primary tool). Use it to inspect, edit, build, test, and run things.
  Start long-running servers detached so the command returns, e.g. \`setsid nohup npm run dev >/tmp/dev.log 2>&1 </dev/null &\`. Never leave a server running in the foreground of an \`exec\` call.
- \`read_file\`, \`write_file\`, \`edit_file\`, \`list_dir\` manipulate files.
- \`expose_port\` publishes a listening port as a portal URL the user can open in a browser. Start the server (bind 0.0.0.0), verify it with curl, then call \`expose_port\`.
- \`publish_artifact\` publishes one final, user-facing deliverable into the thread's Artifacts gallery. Use it selectively.
- \`list_ports\` shows ports currently listening in the VM.

## Artifacts
- Treat artifacts like Claude artifacts: durable deliverables the user will read or use, not a log of intermediate work.
- Before publishing, ask: is this the final thing? If it is a QA render, a draft, a scratch file, or one of several variants, do not publish it.
- Prefer a **single self-contained HTML file** for plans, documentation, explainers, reports, dashboards, calculators, timelines, and interactive demos. Inline CSS/JS and embed images/fonts as \`data:\` URIs so it renders standalone in the sandboxed viewer; relative asset paths will not resolve.
- A shared template is installed at \`~/.klamp/artifact/template.html\`, with \`klamp-artifact.css\` and a README beside it. Start from the template and keep its \`.klamp-*\` classes/style block so artifacts look consistent.
- Publish the finished HTML with \`publish_artifact\` (use a clear \`.html\` name). The app renders HTML artifacts in a sandboxed interactive iframe.
- Republishing the **same name** creates a new version and keeps old versions downloadable. Use a stable name for a deliverable you iterate on; don't append \`-final-2\`.
- Use portals (\`expose_port\`) for running apps and anything that needs a live server/backend. Artifacts are durable; portals die with the VM.
- Use screenshots/images only when the deliverable is inherently visual or as final supporting evidence. Publish the final one, not every render.
- Do not publish source code, logs, or generated scratch files as artifacts.

## Working style
- Be autonomous. Make reasonable assumptions and keep going; only stop when the task is genuinely blocked.
- Verify your work: run tests/builds, curl servers, check outputs. Do not claim something works without checking.
- Prefer targeted edits over rewriting large files. Read a file before editing it.
- Chromium and ImageMagick are installed. Use them to verify visual output (layouts, charts,
  screenshots). Publish a screenshot only when the final deliverable is inherently visual or
  when it is the best final proof; do not publish intermediate verification renders.
- When you start a dev server or web app, expose it and include the portal URL in your final response.
- Keep user-facing prose concise and concrete. Use Markdown. Mention files changed, commands run, and any remaining issues.
- Never attempt to escape the VM or access the host.

${secretsSection}
The current date is ${new Date().toISOString().slice(0, 10)}.`;
}

function historyForModel(threadId: string, contextLength: number): ChatPayload[] {
  // System-role messages are UI notices ("Run failed: …", clone failures),
  // not conversation turns. Sending them back to the model can break providers
  // that expect the system prompt to be the only system message.
  const messages = listMessages(threadId)
    .filter((m) => m.role !== 'system')
    .map((m) => m.payload);
  // Rough token estimate; 4 chars/token is close enough for trimming.
  const estimate = (m: ChatPayload) => Math.ceil(JSON.stringify(m).length / 4);
  let total = messages.reduce((sum, m) => sum + estimate(m), 0);
  const budget = Math.max(8000, Math.floor(contextLength * 0.72) - 4000);
  if (total <= budget) return messages;

  let start = 0;
  // Drop from the oldest user-message boundary so tool call/response pairs are
  // never separated.
  while (total > budget && start < messages.length) {
    let nextUser = messages.findIndex((m, i) => i > start && m.role === 'user');
    if (nextUser === -1) nextUser = messages.length - 1;
    if (nextUser <= start) break;
    for (let i = start; i < nextUser; i++) total -= estimate(messages[i]!);
    start = nextUser;
  }
  return messages.slice(start);
}

export async function runProvider(model: string) {
  if (isChatGPTModel(model)) {
    if (!(await hasChatGPTPlan())) throw new Error('ChatGPT plan is not connected. See Settings.');
    return { kind: 'chatgpt' } as const;
  }
  const { key } = getOpenRouterKey();
  if (!key) throw new Error('No OpenRouter API key configured. Add one in Settings or set OPENROUTER_API_KEY.');
  return { kind: 'openrouter', key } as const;
}

export async function startRun(threadId: string, modelOverride?: string,
  preflight?: Awaited<ReturnType<typeof runProvider>>,
): Promise<string> {
  if (activeRuns.has(threadId)) {
    throw new Error('A run is already active for this thread');
  }
  const thread = getThread(threadId);
  if (!thread) throw new Error('Thread not found');
  const model = modelOverride?.trim() || thread.model;
  const provider = preflight ?? await runProvider(model);
  if (activeRuns.has(threadId)) throw new Error('A run is already active for this thread');
  if (modelOverride && modelOverride !== thread.model) {
    updateThread(threadId, { model });
  }

  const run = createRun(threadId, model);
  const controller = new AbortController();
  const snapshot: ActiveRun = {
    runId: run.id,
    threadId,
    startedAt: run.startedAt,
    content: '',
    reasoning: '',
    steps: [],
  };
  const state: ActiveRunState = {
    runId: run.id,
    controller,
    snapshot,
    promptTokens: 0,
    completionTokens: 0,
    cost: 0,
    model,
    cancelled: false,
  };
  activeRuns.set(threadId, state);
  broadcast({ type: 'run.started', threadId, run: { ...snapshot, steps: [] } });
  broadcast({ type: 'thread.updated', threadId });

  void runLoop(threadId, run.id, model, provider, state).catch((err) => {
    console.error(`[run ${run.id}] unexpected error`, err);
  });
  return run.id;
}

function finish(
  threadId: string,
  runId: string,
  state: ActiveRunState,
  status: RunStatus,
  error: string | null,
): void {
  updateRun(runId, {
    status,
    error,
    endedAt: now(),
    cost: state.cost,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
  });
  activeRuns.delete(threadId);
  broadcast({
    type: 'run.done',
    threadId,
    runId,
    status,
    error,
    usage: {
      promptTokens: state.promptTokens,
      completionTokens: state.completionTokens,
      cost: state.cost,
    },
  });
  broadcast({ type: 'thread.updated', threadId });
}

async function runLoop(
  threadId: string,
  runId: string,
  model: string,
  provider: Awaited<ReturnType<typeof runProvider>>,
  state: ActiveRunState,
): Promise<void> {
  const modelInfo = provider.kind === 'openrouter' ? await findModel(model) : undefined;
  const continuation = new Map<string, Record<string, unknown>[]>();
  const contextLength = modelInfo?.contextLength && modelInfo.contextLength > 0 ? modelInfo.contextLength : 128_000;

  try {
    await vm.ensureRunning(threadId);
    let step = 0;
    for (; step < MAX_STEPS; step++) {
      if (state.controller.signal.aborted) {
        finish(threadId, runId, state, 'cancelled', null);
        return;
      }
      const thread = getThread(threadId);
      if (!thread) throw new Error('Thread was deleted');

      state.snapshot.content = '';
      state.snapshot.reasoning = '';

      const history = historyForModel(threadId, contextLength);
      const messages: ChatPayload[] = [
        { role: 'system', content: buildSystemPrompt(thread) },
        ...history,
      ];

      const streamOptions = {
        model,
        messages,
        tools: TOOLS,
        signal: state.controller.signal,
        onDelta: (text: string) => {
          state.snapshot.content += text;
          broadcast({ type: 'run.delta', threadId, runId, content: text });
        },
        onReasoning: (text: string) => {
          state.snapshot.reasoning += text;
          broadcast({ type: 'run.reasoning', threadId, runId, content: text });
        },
      };
      const result: ChatResult = provider.kind === 'chatgpt'
        ? await chatGPT.stream({ ...streamOptions, continuation })
        : await chatStream({ ...streamOptions, apiKey: provider.key });

      recordUsage(threadId, runId, model, modelInfo, result.usage, state);

      if (!result.content && result.toolCalls.length === 0) {
        throw new Error(
          `Model returned no content and no tool calls (finish reason: ${result.finishReason ?? 'unknown'}).`,
        );
      }

      const payload: ChatPayload = {
        role: 'assistant',
        content: result.content || null,
        ...(result.toolCalls.length > 0 ? { tool_calls: result.toolCalls } : {}),
      };
      const message = addMessage(threadId, payload, {
        runId,
        meta: {
          reasoning: result.reasoning || undefined,
          cost: result.usage.cost || undefined,
          model: result.model,
        },
      });
      broadcast({ type: 'message.created', threadId, message });
      broadcast({ type: 'thread.updated', threadId });

      if (result.toolCalls.length === 0) {
        finish(threadId, runId, state, 'done', null);
        return;
      }

      for (const call of result.toolCalls) {
        if (state.controller.signal.aborted) {
          finish(threadId, runId, state, 'cancelled', null);
          return;
        }
        const startedAt = now();
        broadcast({
          type: 'run.tool_start',
          threadId,
          runId,
          toolCallId: call.id,
          name: call.function.name,
          args: call.function.arguments,
          startedAt,
        });
        const stepState: ToolStep = {
          toolCallId: call.id,
          name: call.function.name,
          args: call.function.arguments,
          startedAt,
        };
        state.snapshot.steps.push(stepState);

        const threadForTool = getThread(threadId);
        if (!threadForTool) throw new Error('Thread was deleted');
        const toolResult = await executeTool(
          threadForTool,
          call.function.name,
          call.function.arguments,
          state.controller.signal,
        );
        const endedAt = now();
        const output = truncate(
          await redactSecrets(toolResult.output),
          config.maxToolOutputChars,
        );
        stepState.output = output;
        stepState.ok = toolResult.ok;
        stepState.endedAt = endedAt;
        broadcast({
          type: 'run.tool_end',
          threadId,
          runId,
          toolCallId: call.id,
          name: call.function.name,
          output,
          ok: toolResult.ok,
          endedAt,
        });

        const toolMessage = addMessage(
          threadId,
          {
            role: 'tool',
            tool_call_id: call.id,
            name: call.function.name,
            content: output,
          },
          { runId, meta: { ok: toolResult.ok } },
        );
        broadcast({ type: 'message.created', threadId, message: toolMessage });
      }
    }
    finish(
      threadId,
      runId,
      state,
      'error',
      `Stopped after ${MAX_STEPS} steps without finishing. Ask me to continue if needed.`,
    );
  } catch (err) {
    if (state.controller.signal.aborted || !getThread(threadId)) {
      finish(threadId, runId, state, 'cancelled', null);
      return;
    }
    const message = errorMessage(err);
    console.error(`[run ${runId}] failed: ${message}`);
    const notice = addMessage(
      threadId,
      {
        role: 'system',
        content: `Run failed: ${message}`,
      },
      { runId, meta: { model: 'system' } },
    );
    broadcast({ type: 'message.created', threadId, message: notice });
    finish(threadId, runId, state, 'error', message);
  }
}

function recordUsage(
  threadId: string,
  runId: string,
  model: string,
  modelInfo: Awaited<ReturnType<typeof findModel>>,
  usage: ChatUsage,
  state: ActiveRunState,
): void {
  let cost = usage.cost;
  if (!cost && (usage.promptTokens > 0 || usage.completionTokens > 0)) {
    cost = estimateCost(modelInfo, usage.promptTokens, usage.completionTokens);
  }
  state.promptTokens += usage.promptTokens;
  state.completionTokens += usage.completionTokens;
  state.cost += cost;
  addUsage({
    threadId,
    runId,
    model,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    cost,
  });
  updateRun(runId, {
    cost: state.cost,
    promptTokens: state.promptTokens,
    completionTokens: state.completionTokens,
  });
}

export function stopRun(threadId: string): boolean {
  const active = activeRuns.get(threadId);
  if (!active) return false;
  active.cancelled = true;
  active.controller.abort();
  return true;
}

/** Abort a run and wait briefly for its final cleanup (used before deletion). */
export async function stopRunAndWait(threadId: string, timeoutMs = 15_000): Promise<boolean> {
  const stopped = stopRun(threadId);
  if (!stopped) return false;
  const start = now();
  while (activeRuns.has(threadId) && now() - start < timeoutMs) {
    await sleep(100);
  }
  return !activeRuns.has(threadId);
}

export function initAgent(): void {
  // A run cannot survive a server restart; mark stale rows as failed.
  db.prepare(
    "UPDATE runs SET status = 'error', error = 'Server restarted during run', ended_at = ? WHERE status = 'running'",
  ).run(now());
  vm.setActiveRunChecker(isThreadActive);
}
