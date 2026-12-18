import type { ChatPayload, ModelInfo, ToolCall } from '@klamp/shared';
import { CHATGPT_API, ChatGPTCredentials, chatGPTCredentials } from './chatgpt-credentials.js';
import type { ChatResult } from './openrouter.js';
import type { ToolDefinition } from './tools.js';

export const CHATGPT_PREFIX = 'chatgpt:';
const NAMESPACE = 'klamp';
export const isChatGPTModel = (id: string) => id.startsWith(CHATGPT_PREFIX);

function requestError(status: number, code?: string): Error {
  if (status === 401) return new Error('OpenAI rejected ChatGPT plan access. Reconnect from the host.');
  if (status === 429 || code === 'subscription_sharing_usage_limit_exceeded') {
    return new Error('ChatGPT plan usage limit reached. Check ChatGPT Settings → Usage.');
  }
  if (status === 403 || code === 'subscription_sharing_usage_unavailable') {
    return new Error('ChatGPT plan usage is unavailable for this account, workspace, or model.');
  }
  return new Error('ChatGPT plan request could not complete' + (status ? ' (HTTP ' + status + ')' : '') + '.');
}

export function responsesBody(model: string, history: ChatPayload[], defs: ToolDefinition[],
  continuation?: Map<string, Record<string, unknown>[]>,
) {
  const seenCalls = new Set<string>();
  const input: Record<string, unknown>[] = [];
  for (const message of history) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      if (message.tool_call_id && seenCalls.has(message.tool_call_id)) {
        input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content ?? '' });
      }
      continue;
    }
    const previous = continuation?.get(message.tool_calls?.[0]?.id ?? '');
    if (previous) {
      input.push(...previous);
      for (const call of message.tool_calls ?? []) seenCalls.add(call.id);
      continue;
    }
    if (message.content) input.push({ role: message.role, content: message.content });
    for (const call of message.tool_calls ?? []) {
      seenCalls.add(call.id);
      input.push({ type: 'function_call', call_id: call.id, namespace: NAMESPACE,
        name: call.function.name, arguments: call.function.arguments });
    }
  }
  return {
    model: model.slice(CHATGPT_PREFIX.length), stream: true, store: false,
    include: ['reasoning.encrypted_content'],
    instructions: history.filter((m) => m.role === 'system').map((m) => m.content ?? '').join('\n\n'),
    input,
    ...(defs.length ? { tools: [{
      type: 'namespace', name: NAMESPACE, description: 'Tools in the Klamp workspace',
      tools: defs.map((d) => ({ type: 'function', ...d.function, strict: false })),
    }] } : {}),
  };
}

export class ChatGPTProvider {
  private cache: { token: string; until: number; models: ModelInfo[] } | undefined;
  constructor(
    private readonly credentials: Pick<ChatGPTCredentials, 'getAccessToken'> = chatGPTCredentials,
    private readonly request: typeof fetch = fetch,
  ) {}

  async models(force = false): Promise<ModelInfo[]> {
    const token = await this.credentials.getAccessToken();
    if (!force && this.cache?.token === token && this.cache.until > Date.now()) return this.cache.models;
    const res = await this.request(CHATGPT_API + '/models', {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw requestError(res.status);
    }
    const body = await res.json().catch(() => null) as {
      models?: { visibility?: unknown; slug?: unknown; display_name?: unknown }[];
    } | null;
    if (!Array.isArray(body?.models)) throw new Error('OpenAI returned an invalid ChatGPT model catalog.');
    const models: ModelInfo[] = [];
    for (const model of body.models) {
      if (model?.visibility !== 'list' || typeof model.slug !== 'string' || !model.slug
          || typeof model.display_name !== 'string') continue;
      models.push({
        id: CHATGPT_PREFIX + model.slug, name: model.display_name + ' · ChatGPT plan',
        description: 'Uses your ChatGPT plan', contextLength: 0, promptPrice: 0, completionPrice: 0,
        provider: 'chatgpt',
      });
    }
    this.cache = { token, models, until: Date.now() + 5 * 60_000 };
    return models;
  }

  async stream(opts: {
    model: string; messages: ChatPayload[]; tools: ToolDefinition[];
    continuation?: Map<string, Record<string, unknown>[]>;
    signal?: AbortSignal; onDelta?: (text: string) => void;
  }): Promise<ChatResult> {
    const token = await this.credentials.getAccessToken();
    const deadline = AbortSignal.timeout(300_000);
    const signal = opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline;
    const res = await this.request(CHATGPT_API + '/responses', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(responsesBody(opts.model, opts.messages, opts.tools, opts.continuation)), redirect: 'error', signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: { code?: string } } | null;
      throw requestError(res.status, body?.error?.code);
    }
    if (!res.body) throw new Error('ChatGPT returned an empty response.');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let text = '';
    const allowed = new Set(opts.tools.map((t) => t.function.name));
    const parse = (frame: string): ChatResult | undefined => {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data || data === '[DONE]') return;
      let event;
      try { event = JSON.parse(data); }
      catch { throw new Error('ChatGPT returned an invalid stream event.'); }
      if (event.type === 'error' || event.type === 'response.failed' || event.type === 'response.incomplete') {
        throw requestError(0, event.response?.error?.code ?? event.code);
      }
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        text += event.delta;
        opts.onDelta?.(event.delta);
      }
      if (event.type !== 'response.completed') return;
      const response = event.response as {
        status?: string; usage?: { input_tokens?: number; output_tokens?: number };
        output?: (Record<string, unknown> & { content?: { type?: string; text?: string }[] })[];
      } | undefined;
      if (response?.status !== 'completed' || !Array.isArray(response.output)) {
        throw new Error('ChatGPT returned an invalid completion.');
      }
      const toolCalls: ToolCall[] = [];
      const ids = new Set<string>();
      for (const item of response.output) {
        if (item?.type !== 'function_call') continue;
        if ((item.namespace != null && item.namespace !== NAMESPACE) || typeof item.name !== 'string' || !allowed.has(item.name)
            || typeof item.call_id !== 'string' || !item.call_id || ids.has(item.call_id)
            || typeof item.arguments !== 'string') {
          throw new Error('ChatGPT returned an invalid Klamp tool call.');
        }
        ids.add(item.call_id);
        toolCalls.push({ id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } });
      }
      const firstCall = toolCalls[0];
      if (firstCall) {
        // For stateless tool continuations, preserve the model output in this run only.
        opts.continuation?.set(firstCall.id, response.output.filter((item) =>
          item?.type === 'message' || item?.type === 'function_call'
            || (item?.type === 'reasoning' && typeof item.encrypted_content === 'string'),
        ));
      }
      const resultText = response.output.flatMap((item) =>
        item?.type === 'message' && Array.isArray(item.content) ? item.content : [],
      ).filter((item) => item?.type === 'output_text' && typeof item.text === 'string')
        .map((item) => item.text).join('');
      return { content: resultText || text, reasoning: '', toolCalls, finishReason: 'completed',
        usage: { promptTokens: response.usage?.input_tokens ?? 0,
          completionTokens: response.usage?.output_tokens ?? 0, cost: 0 }, model: opts.model };
    };
    try {
      for (;;) {
        const { value, done } = await reader.read();
        pending += decoder.decode(value, { stream: !done });
        let boundary;
        while ((boundary = /\r?\n\r?\n/.exec(pending))) {
          const result = parse(pending.slice(0, boundary.index));
          pending = pending.slice(boundary.index + boundary[0].length);
          if (result) return result;
        }
        if (done) {
          const result = parse(pending);
          if (result) return result;
          throw new Error('ChatGPT stream ended before a completed response.');
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

export const chatGPT = new ChatGPTProvider();
