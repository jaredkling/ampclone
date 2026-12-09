import { config } from './config.js';
import {
  deleteSecretUsage,
  getSecretUsage,
  listSecretUsage,
  recordSecretUsage,
  renameSecretUsage,
} from './db.js';
import { LocalSecretStore } from './local-secret-store.js';
import { OpenBaoStore } from './openbao.js';
import type { SecretStore } from './secret-store.js';
import { errorMessage } from './util.js';

let store: SecretStore | null = null;

export async function initSecretStore(): Promise<SecretStore> {
  if (store) return store;

  if (config.secrets.backend === 'openbao') {
    const openBao = new OpenBaoStore({
      addr: config.secrets.openBao.addr,
      token: config.secrets.openBao.token,
      tokenFile: config.secrets.openBao.tokenFile,
      mount: config.secrets.openBao.mount,
      guestRole: config.secrets.openBao.guestRole,
      guestPolicy: config.secrets.openBao.guestPolicy,
      namespace: config.secrets.openBao.namespace,
      appTokenRenewMs: config.secrets.openBao.appTokenRenewSeconds * 1000,
      usage: {
        list: listSecretUsage,
        get: getSecretUsage,
        record: recordSecretUsage,
        delete: deleteSecretUsage,
        rename: renameSecretUsage,
      },
    });
    try {
      await openBao.init();
      console.log(
        `[secrets] using OpenBao at ${config.secrets.openBao.addr} ` +
          `(mount ${config.secrets.openBao.mount}, guest role ${config.secrets.openBao.guestRole})`,
      );
    } catch (err) {
      console.warn(`[secrets] OpenBao backend is not ready: ${errorMessage(err)}`);
    }
    store = openBao;
    return store;
  }

  const local = new LocalSecretStore();
  try {
    await local.init();
    console.log('[secrets] using local encrypted SQLite backend');
  } catch (err) {
    console.warn(`[secrets] local secret store is not ready: ${errorMessage(err)}`);
  }
  store = local;
  return store;
}

export function getSecretStore(): SecretStore {
  if (!store) throw new Error('Secret store has not been initialized');
  return store;
}
