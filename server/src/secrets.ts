import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { config } from './config.js';
import { getThread } from './db.js';
import { ensureFreshGitHubToken, getGitHubLogin } from './github.js';
import { secretLog } from './log.js';
import { OpenBaoError } from './openbao.js';
import { audited, auditSecretAccess } from './secret-audit.js';
import { isInternalSecretName, redactValues } from './secret-core.js';
import { getSecretStore } from './store.js';
import { currentTrace, withTrace } from './trace.js';
import { errorMessage, shellQuote } from './util.js';
import { execRemote, writeFile } from './vm/ssh.js';

/** Redact every configured value from tool output before it reaches the model. */
export async function redactSecrets(text: string): Promise<string> {
  try {
    const values = await getSecretStore().valuesForRedaction();
    return redactValues(text, values);
  } catch (err) {
    // Redaction must never break the agent loop. A backend outage will be
    // visible in health/settings instead.
    secretLog.warn({ error: errorMessage(err) }, 'redaction unavailable');
    return text;
  }
}

// ---------------------------------------------------------------------------
// Broker: a tiny loopback HTTP API reached from guests through QEMU guestfwd.
// Values are only returned for a valid per-thread token, and are never logged.
// ---------------------------------------------------------------------------

export interface SecretsBrokerHandle {
  port: number;
  close: () => Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function storeErrorStatus(err: unknown): { status: number; message: string } {
  if (err instanceof OpenBaoError) {
    if (err.status === 401 || err.status === 403) {
      return { status: 401, message: 'Invalid or expired thread token' };
    }
    if (err.status === 404) return { status: 404, message: err.message };
    if (err.status === 409) return { status: 409, message: err.message };
    return { status: 503, message: `Secret backend unavailable: ${err.message}` };
  }
  return { status: 503, message: `Secret backend unavailable: ${errorMessage(err)}` };
}

export async function startSecretsBroker(opts: {
  port: number;
}): Promise<SecretsBrokerHandle> {
  const store = getSecretStore();

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const trace = currentTrace();
    if (trace) res.setHeader('x-trace-id', trace.traceId);

    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://broker.invalid');
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }
    if (url.pathname === '/v1/health') {
      sendJson(res, 200, { ok: true, backend: store.kind });
      return;
    }
    if (req.method !== 'GET') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }

    const authorization = req.headers.authorization ?? '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length).trim()
      : '';
    if (!token) {
      auditSecretAccess({
        action: 'auth',
        outcome: 'denied',
        statusCode: 401,
        error: 'Invalid or missing thread token',
      });
      sendJson(res, 401, { error: 'Invalid or missing thread token' });
      return;
    }

    const authStarted = Date.now();
    let authenticated: { threadId: string } | null;
    try {
      authenticated = await store.validateGuestToken(token);
    } catch (err) {
      const failure = storeErrorStatus(err);
      auditSecretAccess({
        action: 'auth',
        outcome: 'error',
        statusCode: failure.status,
        durationMs: Date.now() - authStarted,
        error: failure.message,
      });
      sendJson(res, failure.status, { error: failure.message });
      return;
    }
    if (!authenticated || !getThread(authenticated.threadId)) {
      auditSecretAccess({
        action: 'auth',
        outcome: 'denied',
        statusCode: 401,
        durationMs: Date.now() - authStarted,
        error: 'Invalid or missing thread token',
      });
      sendJson(res, 401, { error: 'Invalid or missing thread token' });
      return;
    }

    const threadId = authenticated.threadId;
    await withTrace({ traceId: trace?.traceId, actor: 'broker', threadId }, async () => {
      if (url.pathname === '/v1/secrets' || url.pathname === '/v1/secrets/') {
        const started = Date.now();
        try {
          const allSecrets = await store.guestList(token);
          const secrets = allSecrets.filter(
            (secret) => !isInternalSecretName(secret.name),
          );
          auditSecretAccess({
            action: 'list',
            outcome: 'ok',
            statusCode: 200,
            durationMs: Date.now() - started,
            detail: `count=${secrets.length}`,
          });
          sendJson(res, 200, {
            secrets: secrets.map((secret) => ({
              name: secret.name,
              description: secret.description,
              updatedAt: secret.updatedAt,
            })),
          });
        } catch (err) {
          const failure = storeErrorStatus(err);
          auditSecretAccess({
            action: 'list',
            outcome: failure.status === 401 ? 'denied' : 'error',
            statusCode: failure.status,
            durationMs: Date.now() - started,
            error: failure.message,
          });
          sendJson(res, failure.status, { error: failure.message });
        }
        return;
      }

      const prefix = '/v1/secrets/';
      if (url.pathname.startsWith(prefix)) {
        let name: string;
        try {
          name = decodeURIComponent(url.pathname.slice(prefix.length));
        } catch {
          sendJson(res, 400, { error: 'Invalid secret name' });
          return;
        }
        if (isInternalSecretName(name)) {
          sendJson(res, 404, { error: `Secret "${name}" not found` });
          return;
        }
        if (name === 'github_token') {
          await ensureFreshGitHubToken().catch((err) =>
            secretLog.warn(
              { error: errorMessage(err) },
              'could not refresh GitHub token before guest access',
            ),
          );
        }
        const started = Date.now();
        try {
          const value = await store.guestGet(token, name);
          if (value === null) {
            auditSecretAccess({
              action: 'get',
              secretName: name,
              outcome: 'error',
              statusCode: 404,
              durationMs: Date.now() - started,
              error: 'Secret not found',
            });
            sendJson(res, 404, { error: `Secret "${name}" not found` });
            return;
          }
          await store.recordGuestUse(name, threadId).catch((err) =>
            secretLog.warn(
              { secretName: name, error: errorMessage(err) },
              'could not record secret use',
            ),
          );
          auditSecretAccess({
            action: 'get',
            secretName: name,
            outcome: 'ok',
            statusCode: 200,
            durationMs: Date.now() - started,
          });
          const response: { name: string; value: string; username?: string } = {
            name,
            value,
          };
          if (name === 'github_token') {
            const login = getGitHubLogin();
            if (login) response.username = login;
          }
          sendJson(res, 200, response);
        } catch (err) {
          const failure = storeErrorStatus(err);
          auditSecretAccess({
            action: 'get',
            secretName: name,
            outcome: failure.status === 401 ? 'denied' : 'error',
            statusCode: failure.status,
            durationMs: Date.now() - started,
            error: failure.message,
          });
          sendJson(res, failure.status, { error: failure.message });
        }
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    });
  };

  const server = http.createServer((req, res) => {
    void withTrace({ actor: 'broker' }, () => handle(req, res)).catch((err) => {
      secretLog.error({ error: errorMessage(err) }, 'broker request failed');
      auditSecretAccess({
        action: 'broker',
        outcome: 'error',
        statusCode: 500,
        error: errorMessage(err),
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal broker error' });
      } else {
        res.end();
      }
    });
  });

  server.on('clientError', (_err, socket) => {
    if (socket.writable) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Secrets broker port ${opts.port} is already in use. ` +
              'Set SECRETS_PORT to a free loopback port.',
          ),
        );
        return;
      }
      reject(err);
    });
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;

  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// ---------------------------------------------------------------------------
// Guest helper: /usr/local/bin/klamp-secret, installed on every boot/resume.
// ---------------------------------------------------------------------------

export function secretClientScript(guestUrl: string): string {
  return String.raw`#!/usr/bin/env python3
"""klamp-secret: fetch this VM's secrets from the host broker at runtime."""
import http.client
import json
import os
import re
import shlex
import sys
import urllib.parse

DEFAULT_URL = __KLAMP_SECRETS_URL__
ENV_FILE = os.environ.get("KLAMP_SECRETS_ENV_FILE", "/etc/klamp/secrets.env")
TOKEN_FILE = os.environ.get("KLAMP_SECRETS_TOKEN_FILE", "/etc/klamp/secrets-token")


def _settings():
    url = os.environ.get("KLAMP_SECRETS_URL")
    token = os.environ.get("KLAMP_SECRETS_TOKEN")
    token_file = os.environ.get("KLAMP_SECRETS_TOKEN_FILE", TOKEN_FILE)
    if not url or not token:
        try:
            with open(ENV_FILE, "r", encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line or line.startswith("#") or "=" not in line:
                        continue
                    key, value = line.split("=", 1)
                    if key == "KLAMP_SECRETS_URL" and not url:
                        url = value
                    elif key == "KLAMP_SECRETS_TOKEN_FILE" and not token:
                        token_file = value
        except OSError:
            pass
    if not token:
        try:
            with open(token_file, "r", encoding="utf-8") as handle:
                token = handle.read().strip()
        except OSError:
            sys.exit("klamp-secret: no broker token found (is this a Klamp VM?)")
    if not url:
        url = DEFAULT_URL
    return url, token


def _request(path):
    url, token = _settings()
    parsed = urllib.parse.urlsplit(url)
    conn = http.client.HTTPConnection(parsed.hostname, parsed.port or 80, timeout=15)
    try:
        conn.request(
            "GET",
            path,
            headers={"Authorization": "Bearer " + token, "Accept": "application/json"},
        )
        response = conn.getresponse()
        body = response.read()
    finally:
        conn.close()
    if response.status != 200:
        try:
            message = json.loads(body.decode("utf-8")).get("error")
        except Exception:
            message = body.decode("utf-8", "replace")[:200]
        sys.exit("klamp-secret: " + (message or ("HTTP %s" % response.status)))
    return json.loads(body.decode("utf-8"))


def _list():
    return _request("/v1/secrets").get("secrets", [])


def _get_entry(name):
    return _request("/v1/secrets/" + urllib.parse.quote(name, safe=""))


def _get(name):
    return _get_entry(name).get("value", "")


def _cmd_list(args):
    secrets = _list()
    if not secrets:
        print("No secrets configured.")
        return
    width = max(len(secret["name"]) for secret in secrets)
    for secret in secrets:
        description = secret.get("description") or ""
        print(secret["name"].ljust(width) + ("  " + description if description else ""))


def _cmd_get(args):
    if not args:
        sys.exit("usage: klamp-secret get NAME [--raw]")
    raw = "--raw" in args
    names = [arg for arg in args if arg != "--raw"]
    if len(names) != 1:
        sys.exit("usage: klamp-secret get NAME [--raw]")
    value = _get(names[0])
    sys.stdout.write(value if raw else value + "\n")


def _cmd_env(args):
    for secret in _list():
        value = _get(secret["name"])
        print("export %s=%s" % (secret["name"], shlex.quote(value)))


def _candidates(host):
    host = host.lower().split(":")[0]
    if host.startswith("www."):
        host = host[4:]
    key = re.sub(r"[^a-z0-9]+", "_", host).strip("_")
    provider = host.split(".")[0]
    names = ["git_" + key, "git_" + key + "_token", provider + "_token", key + "_token"]
    if host.endswith("github.com"):
        names = ["github_token", "github_pat", "gh_token"] + names
    elif host.endswith("gitlab.com"):
        names = ["gitlab_token", "glab_token"] + names
    elif host.endswith("bitbucket.org"):
        names = ["bitbucket_token", "bitbucket_app_password"] + names
    seen = set()
    ordered = []
    for name in names:
        if name not in seen:
            seen.add(name)
            ordered.append(name)
    return ordered, host


def _cmd_git_credential(args):
    fields = {}
    for line in sys.stdin:
        line = line.rstrip("\n")
        if not line:
            break
        if "=" in line:
            key, value = line.split("=", 1)
            fields[key] = value
    host = fields.get("host") or ""
    if not host:
        return
    candidates, host = _candidates(host)
    available = {secret["name"].lower(): secret["name"] for secret in _list()}
    for candidate in candidates:
        actual = available.get(candidate.lower())
        if not actual:
            continue
        entry = _get_entry(actual)
        value = entry.get("value", "")
        if not value:
            continue
        if host.endswith("github.com"):
            username = entry.get("username") or "x-access-token"
        elif host.endswith("gitlab.com"):
            username = "oauth2"
        else:
            username = "git"
        print("username=" + username)
        print("password=" + value)
        print("")
        return


def main():
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help", "help"):
        print("usage: klamp-secret <list|get NAME [--raw]|env|git-credential>")
        return
    command = args[0]
    rest = args[1:]
    if command == "list":
        _cmd_list(rest)
    elif command == "get":
        _cmd_get(rest)
    elif command == "env":
        _cmd_env(rest)
    elif command in ("git-credential", "credential"):
        _cmd_git_credential(rest)
    else:
        sys.exit("klamp-secret: unknown command " + command)


if __name__ == "__main__":
    main()
`.replace('__KLAMP_SECRETS_URL__', JSON.stringify(guestUrl));
}

export interface SecretHelperInstallResult {
  accessor?: string;
}

export async function installSecretHelper(
  sshPort: number,
  threadId: string,
): Promise<SecretHelperInstallResult> {
  if (!config.secrets.enabled) return {};
  const store = getSecretStore();
  const credential = await audited(
    { action: 'token.issue', threadId, detail: store.kind },
    () => store.issueGuestCredential(threadId),
  );
  const token = credential.token;
  const guestUrl = `http://${config.secrets.guestHost}:${config.secrets.guestPort}`;
  const script = secretClientScript(guestUrl);
  const envFile = [
    `KLAMP_SECRETS_URL=${guestUrl}`,
    'KLAMP_SECRETS_TOKEN_FILE=/etc/klamp/secrets-token',
    '',
  ].join('\n');
  const descriptor = crypto
    .createHash('sha256')
    .update('klamp-secret-helper-v3')
    .update(script)
    .update(token)
    .update(envFile)
    .digest('hex')
    .slice(0, 24);

  try {
    await audited(
      { action: 'helper.install', threadId, detail: store.kind },
      async () => {
        // OpenBao guest tokens rotate on every start/resume, so always reinstall.
        // Local HMAC tokens are deterministic and can use the cheap version check.
        if (store.kind === 'local') {
          const current = await execRemote(
            sshPort,
            'cat /etc/klamp/helper-version 2>/dev/null || true',
            { cwd: '/home/agent', timeoutSeconds: 15, maxOutput: 2000 },
          );
          if (current.stdout.trim() === descriptor) return;
        }

        const suffix = crypto.randomBytes(6).toString('hex');
        const tmpScript = `/tmp/.klamp-secret-${suffix}`;
        const tmpToken = `/tmp/.klamp-secrets-token-${suffix}`;
        const tmpEnv = `/tmp/.klamp-secrets-env-${suffix}`;
        await writeFile(sshPort, tmpScript, script);
        await writeFile(sshPort, tmpToken, `${token}\n`);
        await writeFile(sshPort, tmpEnv, envFile);

        const command = [
          `sudo install -D -m 0755 ${shellQuote(tmpScript)} /usr/local/bin/klamp-secret`,
          `sudo ln -sfn /usr/local/bin/klamp-secret /usr/local/bin/amp-secret`,
          `sudo install -D -m 0640 -o root -g ${shellQuote(config.vm.sshUser)} ${shellQuote(tmpToken)} /etc/klamp/secrets-token`,
          `sudo install -D -m 0644 ${shellQuote(tmpEnv)} /etc/klamp/secrets.env`,
          `(git config --global --replace-all credential.helper '!klamp-secret git-credential' || true)`,
          `printf '%s\\n' ${shellQuote(descriptor)} | sudo tee /etc/klamp/helper-version >/dev/null`,
          `rm -f ${shellQuote(tmpScript)} ${shellQuote(tmpToken)} ${shellQuote(tmpEnv)}`,
        ].join(' && ');
        const result = await execRemote(sshPort, command, {
          cwd: '/home/agent',
          timeoutSeconds: 60,
          maxOutput: 4000,
        });
        if (result.code !== 0) {
          throw new Error(`secret helper install exited ${result.code}: ${result.stderr}`);
        }
      },
    );
    return { accessor: credential.accessor };
  } catch (err) {
    // If a freshly minted guest token never made it into the VM, revoke it.
    if (credential.accessor) {
      await audited(
        { action: 'token.revoke', threadId, detail: 'unused' },
        () => store.revokeGuestCredential(credential.accessor!),
      ).catch((revokeErr) => {
        secretLog.warn(
          { error: errorMessage(revokeErr) },
          'could not revoke unused guest token',
        );
      });
    }
    throw err;
  }
}
