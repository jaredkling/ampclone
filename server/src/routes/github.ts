import type { FastifyInstance } from 'fastify';
import type {
  GitHubDevicePoll,
  GitHubDeviceStart,
  GitHubStatus,
} from '@klamp/shared';
import {
  disconnectGitHub,
  getGitHubStatus,
  GitHubAuthError,
  pollGitHubDeviceFlow,
  startGitHubDeviceFlow,
} from '../github.js';
import { withTrace } from '../trace.js';
import { errorMessage } from '../util.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

async function withGitHubErrors<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GitHubAuthError) {
      throw httpError(err.status >= 500 ? 502 : err.status, err.message);
    }
    throw httpError(502, errorMessage(err));
  }
}

export async function githubRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/github/status', async (req): Promise<GitHubStatus> =>
    withTrace({ traceId: req.id, actor: 'ui' }, () =>
      withGitHubErrors(() => getGitHubStatus()),
    ),
  );

  app.post('/api/github/device/start', async (req): Promise<GitHubDeviceStart> =>
    withTrace({ traceId: req.id, actor: 'ui' }, () =>
      withGitHubErrors(() => startGitHubDeviceFlow()),
    ),
  );

  app.post('/api/github/device/poll', async (req): Promise<GitHubDevicePoll> => {
    const body = (req.body ?? {}) as { flowId?: string };
    if (typeof body.flowId !== 'string' || !body.flowId) {
      throw httpError(400, 'flowId is required');
    }
    return withTrace({ traceId: req.id, actor: 'ui' }, () =>
      withGitHubErrors(() => pollGitHubDeviceFlow(body.flowId!)),
    );
  });

  app.post('/api/github/disconnect', async (req) =>
    withTrace({ traceId: req.id, actor: 'ui' }, () =>
      withGitHubErrors(async () => {
        await disconnectGitHub();
        return { ok: true };
      }),
    ),
  );
}
