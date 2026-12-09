// A tiny OpenRouter-compatible mock used by tools/smoke-test.mjs.
// Run: node tools/mock-openrouter.mjs [port]
import http from 'node:http';

const port = Number(process.argv[2] ?? 4000);

function sse(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url?.endsWith('/models')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'mock/model',
            name: 'Mock Agent Model',
            description: 'Deterministic model for local smoke tests.',
            context_length: 128000,
            architecture: { output_modalities: ['text'] },
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
        ],
      }),
    );
    return;
  }

  if (req.method === 'GET' && req.url?.includes('/key')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { label: 'mock key', usage: 0, limit: null } }));
    return;
  }

  if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const toolMessages = messages.filter((m) => m.role === 'tool');
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      console.log(
        `[mock] request model=${body.model} messages=${messages.length} toolResults=${toolMessages.length} user=${JSON.stringify(lastUser?.content ?? '').slice(0, 80)}`,
      );

      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      if (toolMessages.length === 0) {
        sse(res, {
          model: 'mock/model',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_exec_1',
                    type: 'function',
                    function: {
                      name: 'exec',
                      arguments: JSON.stringify({
                        command:
                          'echo "hello from the mock agent" > /home/agent/workspace/agent.txt && cat /home/agent/workspace/agent.txt',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
        sse(res, {
          model: 'mock/model',
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: 'call_artifact_1',
                    type: 'function',
                    function: {
                      name: 'publish_artifact',
                      arguments: JSON.stringify({
                        path: '/home/agent/workspace/agent.txt',
                        name: 'agent-artifact.txt',
                        description: 'Published by the mock agent smoke test (live UI).',
                      }),
                    },
                  },
                ],
              },
            },
          ],
        });
        sse(res, {
          model: 'mock/model',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 1200, completion_tokens: 45, cost: 0.00012 },
        });
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const text =
        'Smoke test complete. I ran a shell command inside the VM and published `hello.txt` as an artifact.';
      for (const word of text.split(' ')) {
        sse(res, {
          model: 'mock/model',
          choices: [{ index: 0, delta: { content: `${word} ` } }],
        });
      }
      sse(res, {
        model: 'mock/model',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1500, completion_tokens: 60, cost: 0.00018 },
      });
      res.write('data: [DONE]\n\n');
      res.end();
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[mock] OpenRouter mock listening on http://127.0.0.1:${port}/api/v1`);
});
