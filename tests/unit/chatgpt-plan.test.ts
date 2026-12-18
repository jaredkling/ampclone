import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ChatGPTProvider, responsesBody } from '../../server/src/chatgpt.js';
import { ChatGPTCredentials } from '../../server/src/chatgpt-credentials.js';

const tool = { type: 'function' as const, function: { name: 'read_file', description: 'Read file',
  parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
const credential = { getAccessToken: async () => 'stub-access-token' };

function sse(events: unknown[]): Response {
  const chunks = new TextEncoder().encode(events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''));
  return new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < chunks.length; i += 17) controller.enqueue(chunks.slice(i, i + 17));
      controller.close();
    },
  }));
}

test('official Responses options, namespaced tools, streamed completion and stateless tool continuation', async () => {
  const requests: any[] = [];
  const call = { type: 'function_call', namespace: 'klamp', name: 'read_file', call_id: 'call_1', arguments: '{"path":"notes.md"}' };
  const reasoning = { type: 'reasoning', summary: [], encrypted_content: 'opaque' };
  const msg = { type: 'message', content: [{ type: 'output_text', text: 'Test ✓' }] };
  const provider = new ChatGPTProvider(credential, async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer stub-access-token');
    assert.equal(init?.redirect, 'error');
    requests.push(JSON.parse(String(init?.body)));
    return requests.length === 1
      ? sse([{ type: 'response.completed', response: { status: 'completed', output: [reasoning, call], usage: { input_tokens: 10 } } }])
      : sse([{ type: 'response.output_text.delta', delta: 'Test ✓' },
        { type: 'response.completed', response: { status: 'completed', output: [msg], usage: { output_tokens: 3 } } }]);
  });
  const continuation = new Map();
  const messages = [
    { role: 'system' as const, content: 'Instructions' },
    { role: 'user' as const, content: 'Read notes' },
  ];
  const first = await provider.stream({ model: 'chatgpt:test', messages, tools: [tool], continuation });
  assert.equal(first.toolCalls[0]?.id, 'call_1');
  assert.deepEqual(requests[0], {
    model: 'test', stream: true, store: false, include: ['reasoning.encrypted_content'], instructions: 'Instructions',
    input: [{ role: 'user', content: 'Read notes' }],
    tools: [{ type: 'namespace', name: 'klamp', description: 'Tools in the Klamp workspace',
      tools: [{ type: 'function', ...tool.function, strict: false }] }],
  });
  const deltas: string[] = [];
  const second = await provider.stream({
    model: 'chatgpt:test', tools: [tool], continuation, onDelta: (text) => deltas.push(text),
    messages: [...messages, { role: 'assistant', content: null, tool_calls: first.toolCalls },
      { role: 'tool', content: 'Read result', tool_call_id: 'call_1' }],
  });
  assert.deepEqual(requests[1].input.slice(1), [reasoning, call,
    { type: 'function_call_output', call_id: 'call_1', output: 'Read result' }]);
  assert.equal(second.content, 'Test ✓');
  assert.deepEqual(deltas, ['Test ✓']);
  assert.equal(second.usage.completionTokens, 3);
  assert.equal(second.usage.cost, 0);
});

test('do not act on incomplete streams, plan-limit errors or unexpected tools', async () => {
  for (const [events, pattern] of [
    [[{ type: 'response.output_text.delta', delta: 'partial' }], /before a completed response/],
    [[{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }], /usage limit/],
    [[{ type: 'response.completed', response: { status: 'completed', output: [
      { type: 'function_call', namespace: 'untrusted', name: 'read_file', call_id: 'a', arguments: '{}' },
    ] } }], /invalid Klamp tool call/],
  ] as const) {
    const provider = new ChatGPTProvider(credential, async () => sse([...events]));
    await assert.rejects(provider.stream({ model: 'chatgpt:test', messages: [], tools: [tool] }), pattern);
  }
  assert.deepEqual(responsesBody('chatgpt:test', [{ role: 'tool', tool_call_id: 'orphan', content: 'old' }], []).input, []);
});

test('catalog shows only entitled display entries and caches per credential', async () => {
  let checks = 0;
  let token = 'one';
  const provider = new ChatGPTProvider({ getAccessToken: async () => token }, async (url, opts) => {
    assert.equal(url, 'https://api.openai.com/v1/models');
    assert.equal(new Headers(opts?.headers).get('authorization'), 'Bearer ' + token);
    checks++;
    return Response.json({ models: [
      { slug: 'model-a', display_name: 'Model A', visibility: 'list' },
      { slug: 'model-b', display_name: 'Model B', visibility: 'hidden' },
    ] });
  });
  assert.deepEqual((await provider.models()).map((x) => x.id), ['chatgpt:model-a']);
  await provider.models();
  assert.equal(checks, 1);
  token = 'two';
  await provider.models();
  assert.equal(checks, 2);
});

test('reject weak permissions; serialize renewal and persist the rotated credential privately', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'klamp-chatgpt-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.json');
  await fs.writeFile(file, JSON.stringify({ client_id: 'oaiapp_mock', access_token: 'old',
    refresh_token: 'first', scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'], expires_at: 0 }), { mode: 0o644 });
  let refreshes = 0;
  const credentials = new ChatGPTCredentials(file, async (url, opts) => {
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
    assert.equal((opts?.body as URLSearchParams).get('refresh_token'), 'first');
    refreshes++;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600, token_type: 'Bearer' });
  });
  assert.equal(await credentials.configured(), false);
  await fs.chmod(file, 0o600);
  assert.equal(await credentials.configured(), true);
  assert.deepEqual(await Promise.all(Array.from({ length: 6 }, () => credentials.getAccessToken())), Array(6).fill('new'));
  assert.equal(refreshes, 1);
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).refresh_token, 'rotated');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  const other = path.join(dir, 'alias');
  await fs.symlink(file, other);
  assert.equal(await new ChatGPTCredentials(other).configured(), false);
});

test('OAuth callback binds state and client; ID token verifies signature, audience, nonce and expiry', async () => {
  const { callbackValues, validateIdentity } = await import('../../tools/chatgpt-plan.mjs');
  const url = (query: string) => new URL('http://127.0.0.1:1455/auth/callback?' + query);
  assert.equal(callbackValues(url('state=no&code=test&client_id=oaiapp_mock'), 'yes'), null);
  assert.throws(() => callbackValues(url('state=yes&code=test&client_id=oaiapp_other'), 'yes', 'oaiapp_mock'), /matching/);
  assert.deepEqual(callbackValues(url('state=yes&code=test&client_id=oaiapp_mock'), 'yes'),
    { code: 'test', clientId: 'oaiapp_mock' });
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const webKey = { ...publicKey.export({ format: 'jwk' }), kid: 'mock', alg: 'RS256', use: 'sig' };
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'mock' })).toString('base64url');
  const body = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', aud: 'oaiapp_mock',
    sub: 'subject', nonce: 'expected', iat: 0, exp: 1000 })).toString('base64url');
  const jwt = header + '.' + body + '.' + sign('RSA-SHA256', Buffer.from(header + '.' + body), privateKey).toString('base64url');
  assert.equal(validateIdentity(jwt, [webKey], 'oaiapp_mock', 'expected', 0), 'subject');
  assert.throws(() => validateIdentity(jwt, [webKey], 'oaiapp_mock', 'wrong', 0), /did not match/);
  assert.throws(() => validateIdentity(jwt, [webKey], 'oaiapp_other', 'expected', 0), /did not match/);
  assert.throws(() => validateIdentity(jwt, [webKey], 'oaiapp_mock', 'expected', 1000000), /did not match/);
  assert.throws(() => validateIdentity(header + '.' + body + '.AA', [webKey], 'oaiapp_mock', 'expected', 0), /signature/);
});
