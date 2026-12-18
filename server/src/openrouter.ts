import type { ChatPayload, ModelInfo, ToolCall } from '@klamp/shared';
import { config } from './config.js';
import { now, errorMessage } from './util.js';

const API = config.openRouterBaseUrl;

let modelCache: { at: number; models: ModelInfo[] } | null = null;

function parsePrice(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export async function fetchModels(force = false): Promise<ModelInfo[]> {
  if (!force && modelCache && now() - modelCache.at < 30 * 60_000) return modelCache.models;
  const res = await fetch(`${API}/models`, {
    headers: { 'HTTP-Referer': 'https://github.com/klamp', 'X-Title': 'Klamp' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`OpenRouter models request failed: HTTP ${res.status}`);
  const body = (await res.json()) as {
    data: {
      id: string;
      name: string;
      description?: string;
      context_length?: number;
      architecture?: { output_modalities?: string[] };
      pricing?: { prompt?: string; completion?: string };
    }[];
  };
  const models: ModelInfo[] = body.data
    .filter((m) => !m.architecture?.output_modalities || m.architecture.output_modalities.includes('text'))
    .map((m) => ({
      id: m.id,
      name: m.name,
      contextLength: Number(m.context_length ?? 0),
      promptPrice: parsePrice(m.pricing?.prompt),
      completionPrice: parsePrice(m.pricing?.completion),
      description: m.description ?? '',
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  modelCache = { at: now(), models };
  return models;
}

export async function findModel(id: string): Promise<ModelInfo | undefined> {
  try {
    const models = await fetchModels();
    return models.find((m) => m.id === id);
  } catch {
    return undefined;
  }
}

export function estimateCost(
  model: ModelInfo | undefined,
  promptTokens: number,
  completionTokens: number,
): number {
  if (!model) return 0;
  return promptTokens * model.promptPrice + completionTokens * model.completionPrice;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  cost: number;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: ChatUsage;
  model: string;
}

interface ToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export async function chatStream(opts: {
  apiKey: string;
  model: string;
  messages: ChatPayload[];
  tools?: ToolDef[];
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  onReasoning?: (text: string) => void;
}): Promise<ChatResult> {
  const body: Record<string, unknown> = {
    model: opts.model,
    messages: opts.messages,
    stream: true,
    usage: { include: true },
  };
  if (opts.tools && opts.tools.length > 0) {
    body.tools = opts.tools;
    body.tool_choice = 'auto';
    body.parallel_tool_calls = true;
  }

  const res = await fetch(`${API}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://github.com/klamp',
      'X-Title': 'Klamp',
    },
    body: JSON.stringify(body),
    signal: opts.signal,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    let detail = text;
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string }; message?: string };
      detail = parsed.error?.message ?? parsed.message ?? text;
    } catch {
      /* keep text */
    }
    if (res.status === 401) throw new Error('OpenRouter rejected the API key (401). Check Settings.');
    if (res.status === 402) throw new Error(`OpenRouter says you are out of credits (402). ${detail}`);
    if (res.status === 429) throw new Error(`OpenRouter rate limit (429). ${detail}`);
    throw new Error(`OpenRouter error ${res.status}: ${detail.slice(0, 1000)}`);
  }
  if (!res.body) throw new Error('OpenRouter returned an empty response body');

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let reasoning = '';
  let finishReason: string | null = null;
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let usage: ChatUsage | null = null;
  let returnedModel = opts.model;

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const data = trimmed.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let payload: any;
    try {
      payload = JSON.parse(data);
    } catch {
      return;
    }
    if (payload.error) {
      const message =
        payload.error?.message ?? payload.error?.metadata?.raw ?? JSON.stringify(payload.error);
      throw new Error(`OpenRouter stream error: ${message}`);
    }
    if (payload.model) returnedModel = payload.model;
    if (payload.usage) {
      usage = {
        promptTokens: Number(payload.usage.prompt_tokens ?? 0),
        completionTokens: Number(payload.usage.completion_tokens ?? 0),
        cost: Number(payload.usage.cost ?? 0),
      };
    }
    const choice = payload.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      content += delta.content;
      opts.onDelta?.(delta.content);
    }
    if (typeof delta.reasoning === 'string' && delta.reasoning.length > 0) {
      reasoning += delta.reasoning;
      opts.onReasoning?.(delta.reasoning);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const index = Number(call.index ?? 0);
        const existing = toolCalls.get(index) ?? { id: '', name: '', arguments: '' };
        if (call.id) existing.id = call.id;
        if (call.function?.name) existing.name += call.function.name;
        if (call.function?.arguments) existing.arguments += call.function.arguments;
        toolCalls.set(index, existing);
      }
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        handleLine(line);
      }
    }
    if (buffer.trim()) handleLine(buffer);
  } catch (err) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    const message = errorMessage(err);
    if (message.startsWith('OpenRouter stream error')) throw err;
    throw new Error(`OpenRouter stream failed: ${message}`);
  }

  const calls: ToolCall[] = [...toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => c.name)
    .map(([, c], i) => ({
      id: c.id || `call_${now()}_${i}`,
      type: 'function',
      function: { name: c.name, arguments: c.arguments || '{}' },
    }));

  if (!usage) {
    usage = { promptTokens: 0, completionTokens: 0, cost: 0 };
  }

  return {
    content,
    reasoning,
    toolCalls: calls,
    finishReason,
    usage,
    model: returnedModel,
  };
}

export async function checkKey(
  apiKey: string,
): Promise<{ ok: boolean; message: string; usage?: number; limit?: number | null }> {
  const res = await fetch(`${API}/key`, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) {
    return { ok: false, message: `OpenRouter key check failed: HTTP ${res.status}` };
  }
  const body = (await res.json()) as {
    data?: { label?: string; usage?: number; limit?: number | null };
  };
  return {
    ok: true,
    message: body.data?.label ? `Key valid — ${body.data.label}` : 'Key valid',
    usage: body.data?.usage,
    limit: body.data?.limit ?? null,
  };
}
