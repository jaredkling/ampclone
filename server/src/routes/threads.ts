import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import type { CreateThreadInput, SendMessageInput, Thread } from '@klamp/shared';
import { getActiveRun, isThreadActive, runProvider, startRun, stopRun, stopRunAndWait } from '../agent.js';
import { paths } from '../config.js';
import {
  addMessage,
  createThread,
  deleteThread,
  getThread,
  getThreadBySlug,
  getEffectiveSettings,
  listMessages,
  listThreads,
  updateThread,
} from '../db.js';
import { broadcast } from '../events.js';
import { errorMessage, newId, shortId } from '../util.js';
import { vm } from '../vm/manager.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

async function withDisk(thread: Thread): Promise<Thread> {
  return { ...thread, diskBytes: await vm.diskBytes(thread.id) };
}

export async function threadRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/threads', async () => {
    const threads = listThreads();
    return Promise.all(threads.map(withDisk));
  });

  app.post('/api/threads', async (req) => {
    const body = (req.body ?? {}) as CreateThreadInput;
    const settings = getEffectiveSettings();
    const slug = await uniqueSlug();
    const title = (body.title ?? '').trim() || 'New thread';
    const thread = createThread({
      title,
      model: (body.model ?? settings.defaultModel).trim(),
      slug,
      workdir: `/home/agent/workspace`,
      vcpu: clampInt(body.vcpu, settings.vmVcpu, 1, 16),
      ramMb: clampInt(body.ramMb, settings.vmRamMb, 1024, 32768),
    });
    broadcast({ type: 'thread.updated', threadId: thread.id });
    void vm.provision(thread, { repository: body.repository?.trim() || undefined });
    return withDisk(thread);
  });

  app.get('/api/threads/:id', async (req) => {
    const { id } = req.params as { id: string };
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    return {
      thread: await withDisk(thread),
      messages: listMessages(id),
      run: getActiveRun(id),
    };
  });

  app.patch('/api/threads/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { title?: string; model?: string };
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    if (typeof body.title === 'string' && body.title.trim()) {
      updateThread(id, { title: body.title.trim().slice(0, 200) });
    }
    if (typeof body.model === 'string' && body.model.trim()) {
      updateThread(id, { model: body.model.trim() });
    }
    broadcast({ type: 'thread.updated', threadId: id });
    return withDisk(getThread(id)!);
  });

  app.delete('/api/threads/:id', async (req) => {
    const { id } = req.params as { id: string };
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    await stopRunAndWait(id);
    await vm.destroy(id);
    await fs.rm(paths.artifactDir(id), { recursive: true, force: true });
    deleteThread(id);
    broadcast({ type: 'thread.updated', threadId: id });
    return { ok: true };
  });

  app.post('/api/threads/:id/start', async (req) => {
    const { id } = req.params as { id: string };
    try {
      await vm.ensureRunning(id);
    } catch (err) {
      throw httpError(500, errorMessage(err));
    }
    return withDisk(getThread(id)!);
  });

  app.post('/api/threads/:id/suspend', async (req) => {
    const { id } = req.params as { id: string };
    if (isThreadActive(id)) throw httpError(409, 'Stop the running agent before suspending');
    await vm.suspend(id);
    return withDisk(getThread(id)!);
  });

  app.post('/api/threads/:id/shutdown', async (req) => {
    const { id } = req.params as { id: string };
    if (isThreadActive(id)) throw httpError(409, 'Stop the running agent before shutting down');
    await vm.shutdown(id);
    return withDisk(getThread(id)!);
  });

  app.post('/api/threads/:id/reset', async (req) => {
    const { id } = req.params as { id: string };
    if (isThreadActive(id)) throw httpError(409, 'Stop the running agent before resetting the VM');
    await vm.reset(id);
    const thread = getThread(id)!;
    void vm.provision(thread);
    return withDisk(thread);
  });

  app.get('/api/threads/:id/run', async (req) => {
    const { id } = req.params as { id: string };
    return { run: getActiveRun(id) };
  });

  app.post('/api/threads/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as SendMessageInput;
    const content = (body.content ?? '').trim();
    if (!content) throw httpError(400, 'Message content is required');
    if (isThreadActive(id)) throw httpError(409, 'The agent is already running in this thread');
    const thread = getThread(id);
    if (!thread) throw httpError(404, 'Thread not found');
    const model = typeof body.model === 'string' ? body.model.trim() || thread.model : thread.model;
    let provider: Awaited<ReturnType<typeof runProvider>>;
    try {
      provider = await runProvider(model);
    } catch (err) {
      throw httpError(400, errorMessage(err));
    }

    if (isThreadActive(id)) throw httpError(409, 'The agent is already running in this thread');
    const message = addMessage(id, { role: 'user', content });
    broadcast({ type: 'message.created', threadId: id, message });
    if (thread.title === 'New thread' || /^new thread$/i.test(thread.title)) {
      const firstLine = content.split('\n')[0] ?? content;
      updateThread(id, { title: firstLine.slice(0, 70) });
    }
    const runId = await startRun(id, model, provider);
    broadcast({ type: 'thread.updated', threadId: id });
    return { runId, message };
  });

  app.post('/api/threads/:id/stop', async (req) => {
    const { id } = req.params as { id: string };
    return { stopped: stopRun(id) };
  });

  app.get('/api/threads/by-slug/:slug', async (req) => {
    const { slug } = req.params as { slug: string };
    const thread = getThreadBySlug(slug);
    if (!thread) throw httpError(404, 'Thread not found');
    return withDisk(thread);
  });
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

async function uniqueSlug(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const slug = shortId(6);
    if (!getThreadBySlug(slug)) return slug;
  }
  return newId().slice(0, 8);
}
