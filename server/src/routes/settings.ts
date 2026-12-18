import type { FastifyInstance } from 'fastify';
import type { Settings, SettingsPatch } from '@klamp/shared';
import { config } from '../config.js';
import {
  deleteSetting,
  getEffectiveSettings,
  getOpenRouterKey,
  setSetting,
} from '../db.js';
import { getGitHubClientId, setGitHubClientId } from '../github.js';
import { checkKey, fetchModels } from '../openrouter.js';
import { chatGPT } from '../chatgpt.js';
import { hasChatGPTPlan } from '../chatgpt-credentials.js';
import { isInternalSecretName } from '../secret-core.js';
import { getSecretStore } from '../store.js';
import { withTrace } from '../trace.js';
import { errorMessage } from '../util.js';
import { vm } from '../vm/manager.js';

function httpError(status: number, message: string): Error {
  const err = new Error(message) as Error & { statusCode: number };
  err.statusCode = status;
  return err;
}

async function secretStatus(): Promise<{
  secretsEnabled: boolean;
  secretsBackend: 'local' | 'openbao';
  secretCount: number;
  secretsReady: boolean;
}> {
  const store = getSecretStore();
  const [health, secrets] = await Promise.allSettled([store.health(), store.list()]);
  return {
    secretsEnabled: config.secrets.enabled,
    secretsBackend: store.kind,
    secretCount:
      secrets.status === 'fulfilled'
        ? secrets.value.filter((secret) => !isInternalSecretName(secret.name)).length
        : 0,
    secretsReady: health.status === 'fulfilled' ? health.value.ok : false,
  };
}

export async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/settings', async (req): Promise<Settings> => {
    const effective = getEffectiveSettings();
    const { source } = getOpenRouterKey();
    const base = vm.baseStatus();
    const secrets = await withTrace({ traceId: req.id, actor: 'ui' }, () => secretStatus());
    return {
      ...effective,
      hasOpenRouterKey: source !== 'none',
      chatGPTPlanEnabled: config.chatGPTPlanEnabled,
      hasChatGPTPlan: await hasChatGPTPlan(),
      openRouterKeySource: source,
      baseImageReady: base.ready,
      qemuAvailable: base.qemu,
      ...secrets,
      githubClientId: getGitHubClientId(),
    };
  });

  app.patch('/api/settings', async (req): Promise<Settings> => {
    const body = (req.body ?? {}) as SettingsPatch;
    if (typeof body.defaultModel === 'string') {
      if (!body.defaultModel.trim()) throw httpError(400, 'defaultModel cannot be empty');
      setSetting('default_model', body.defaultModel.trim());
    }
    if (body.idleSuspendSeconds !== undefined) {
      const n = Number(body.idleSuspendSeconds);
      if (!Number.isFinite(n) || n < 0 || n > 86_400) {
        throw httpError(400, 'idleSuspendSeconds must be between 0 and 86400');
      }
      setSetting('idle_suspend_seconds', String(Math.round(n)));
    }
    if (body.vmVcpu !== undefined) {
      const n = Number(body.vmVcpu);
      if (!Number.isInteger(n) || n < 1 || n > 32) throw httpError(400, 'vmVcpu must be 1-32');
      setSetting('vm_vcpu', String(n));
    }
    if (body.vmRamMb !== undefined) {
      const n = Number(body.vmRamMb);
      if (!Number.isInteger(n) || n < 512 || n > 65536) {
        throw httpError(400, 'vmRamMb must be 512-65536');
      }
      setSetting('vm_ram_mb', String(n));
    }
    if (body.openRouterKey !== undefined) {
      if (body.openRouterKey === null || body.openRouterKey.trim() === '') {
        deleteSetting('openrouter_key');
      } else {
        setSetting('openrouter_key', body.openRouterKey.trim());
      }
    }
    if (body.githubClientId !== undefined) {
      const clientId = body.githubClientId.trim();
      if (clientId.length > 200) throw httpError(400, 'githubClientId is too long');
      setGitHubClientId(clientId);
    }
    const effective = getEffectiveSettings();
    const { source } = getOpenRouterKey();
    const base = vm.baseStatus();
    const secrets = await withTrace({ traceId: req.id, actor: 'ui' }, () => secretStatus());
    return {
      ...effective,
      hasOpenRouterKey: source !== 'none',
      chatGPTPlanEnabled: config.chatGPTPlanEnabled,
      hasChatGPTPlan: await hasChatGPTPlan(),
      openRouterKeySource: source,
      baseImageReady: base.ready,
      qemuAvailable: base.qemu,
      ...secrets,
      githubClientId: getGitHubClientId(),
    };
  });

  app.post('/api/settings/test-key', async (req) => {
    const body = (req.body ?? {}) as { key?: string };
    const key = body.key?.trim() || getOpenRouterKey().key;
    if (!key) throw httpError(400, 'No API key to test');
    try {
      return await checkKey(key);
    } catch (err) {
      throw httpError(502, errorMessage(err));
    }
  });

  app.get('/api/models', async (req) => {
    const { q, refresh } = req.query as { q?: string; refresh?: string };
    try {
      const force = refresh === '1';
      const [openRouter, chatGPTPlan] = await Promise.allSettled([
        fetchModels(force),
        (await hasChatGPTPlan()) ? chatGPT.models(force) : Promise.resolve([]),
      ]);
      if (openRouter.status === 'rejected' &&
          (chatGPTPlan.status === 'rejected' || chatGPTPlan.value.length === 0)) {
        throw openRouter.reason;
      }
      const models = [
        ...(chatGPTPlan.status === 'fulfilled' ? chatGPTPlan.value : []),
        ...(openRouter.status === 'fulfilled' ? openRouter.value : []),
      ];
      const search = q?.trim().toLowerCase();
      return search
        ? models.filter(
            (m) =>
              m.id.toLowerCase().includes(search) || m.name.toLowerCase().includes(search),
          )
        : models;
    } catch (err) {
      throw httpError(502, `Could not load OpenRouter models: ${errorMessage(err)}`);
    }
  });
}
