import { createHash, createPublicKey, randomBytes, randomUUID, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, lstat, open, rename, unlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const issuer = 'https://auth.openai.com';
const tokenURL = issuer + '/api/accounts/oauth/token';
const resource = 'https://api.openai.com/v1';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const callback = '/auth/callback';
const nonceValue = () => randomBytes(32).toString('base64url');
function equalRandom(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a), right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
const directory = path.resolve(process.env.KLAMP_CHATGPT_DIR || 'data/chatgpt');
const sessionPath = path.join(directory, 'session.json');

async function prepareDirectory() {
  process.umask(0o077);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
    throw new Error('Credential directory must be owned by you and mode 0700.');
  }
}

async function safeRead(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 64000 || (stat.mode & 0o077) || stat.uid !== process.getuid?.()) {
      throw new Error('Credential file must be owned by you and mode 0600.');
    }
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function existingSession() {
  try { return JSON.parse(await safeRead(sessionPath)); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

async function saveSession(record) {
  const temp = sessionPath + '.' + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    await rename(temp, sessionPath);
  } finally { await unlink(temp).catch(() => {}); }
}

async function hostId() {
  const file = path.join(directory, 'host-id');
  try { await writeFile(file, 'urn:uuid:' + randomUUID(), { mode: 0o600, flag: 'wx' }); }
  catch (err) { if (err.code !== 'EEXIST') throw err; }
  const id = (await safeRead(file)).trim();
  if (!/^urn:uuid:[0-9a-f-]{36}$/.test(id)) throw new Error('Invalid Klamp host ID.');
  return id;
}

async function request(url, opts) {
  return await fetch(url, { ...opts, redirect: 'error', signal: AbortSignal.timeout(20_000) });
}

export function validateIdentity(jwt, keys, clientId, nonce, now = Date.now()) {
  const [header, body, signature, extra] = jwt.split('.');
  if (!header || !body || !signature || extra !== undefined) throw new Error('Invalid OpenAI ID token.');
  const { alg, kid } = JSON.parse(Buffer.from(header, 'base64url').toString());
  if (alg !== 'RS256' || typeof kid !== 'string' || !kid) throw new Error('Unexpected OpenAI signing key.');
  const jwk = keys.find((key) => key.kid === kid && key.kty === 'RSA'
    && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig'));
  if (!jwk || !verify('RSA-SHA256', Buffer.from(header + '.' + body), createPublicKey({ key: jwk, format: 'jwk' }),
    Buffer.from(signature, 'base64url'))) throw new Error('OpenAI ID token signature could not be verified.');
  const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== issuer || !audience.includes(clientId)
      || (audience.length > 1 && claims.azp !== clientId)
      || (claims.azp !== undefined && claims.azp !== clientId)
      || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now || !equalRandom(claims.nonce, nonce)
      || !Number.isFinite(claims.iat) || claims.iat * 1000 > now + 5000
      || (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf * 1000 > now))
      || typeof claims.sub !== 'string' || !claims.sub) {
    throw new Error('OpenAI identity did not match this sign-in attempt.');
  }
  return claims.sub;
}

export function callbackValues(url, state, knownClientId) {
  if (url.pathname !== callback || url.searchParams.getAll('state').length !== 1
      || !equalRandom(url.searchParams.get('state'), state)) return null;
  if (url.searchParams.has('error')) throw new Error('ChatGPT sign-in was not authorized.');
  const code = url.searchParams.get('code');
  const returned = url.searchParams.get('client_id');
  const clientId = knownClientId || returned;
  if (!code || url.searchParams.getAll('code').length !== 1 || url.searchParams.getAll('client_id').length > 1
      || !/^oaiapp_[\w-]+$/.test(clientId ?? '') || (returned && returned !== clientId)) {
    throw new Error('OpenAI did not return a matching Klamp registration.');
  }
  return { code, clientId };
}

async function signIn(port, fresh) {
  const previous = fresh ? null : await existingSession();
  const knownClient = previous?.client_id;
  if (knownClient && !/^oaiapp_[\w-]+$/.test(knownClient)) throw new Error('Invalid saved Klamp registration.');
  const id = await hostId();
  const state = nonceValue(), nonce = nonceValue(), verifier = nonceValue();
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const redirectURI = 'http://127.0.0.1:' + server.address().port + callback;
  try {
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Sign-in timed out. Start again.')), 5 * 60_000);
      timer.unref();
      let received = false;
      server.on('request', (req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        if (received || req.method !== 'GET' || req.headers.host !== new URL(redirectURI).host) {
          res.writeHead(400).end('Invalid sign-in callback.'); return;
        }
        try {
          const values = callbackValues(new URL(req.url, redirectURI), state, knownClient);
          if (!values) { res.writeHead(400).end('Invalid sign-in callback.'); return; }
          received = true;
          clearTimeout(timer);
          res.end('Klamp received the sign-in response. Check your terminal to confirm the connection.');
          resolve(values);
        } catch {
          received = true;
          clearTimeout(timer);
          res.writeHead(400).end('Sign-in was not completed. Check your terminal.');
          reject(new Error('OpenAI sign-in did not authorize Klamp. Check eligibility and try again.'));
        }
      });
    });
    const params = new URLSearchParams({
      client_id: knownClient || 'dynamic_agent_client', ext_agent_host_id: id, response_type: 'code',
      redirect_uri: redirectURI, scope, resource, state, nonce,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    if (!knownClient) params.set('agent_name_hint', 'Klamp');
    console.log('Open this URL in your own browser. Do not share it:\n' + issuer + '/api/accounts/authorize?' + params);
    const { clientId, code } = await result;
    const res = await request(tokenURL, {
      method: 'POST', body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier,
        redirect_uri: redirectURI, resource,
      }),
    });
    if (!res.ok) throw new Error('OpenAI could not exchange the sign-in code (HTTP ' + res.status + ').');
    const data = await res.json();
    const granted = typeof data.scope === 'string' ? data.scope.split(/\s+/) : [];
    if (!granted.includes('chatgpt.tokens.use.direct') || !granted.includes('resource.invoke')) {
      throw new Error('The selected account did not grant ChatGPT plan usage. No session was saved.');
    }
    if (typeof data.id_token !== 'string' || typeof data.access_token !== 'string' || !data.access_token
        || typeof data.refresh_token !== 'string' || !data.refresh_token || !Number.isFinite(data.expires_in)
        || data.expires_in <= 0 || data.token_type?.toLowerCase() !== 'bearer') {
      throw new Error('OpenAI did not return a complete renewable credential set.');
    }
    const jwks = await request(issuer + '/.well-known/jwks.json');
    if (!jwks.ok) throw new Error('Could not retrieve OpenAI identity verification keys.');
    const { keys } = await jwks.json();
    const subject = validateIdentity(data.id_token, keys, clientId, nonce);
    if (previous?.subject && subject !== previous.subject) throw new Error('ChatGPT returned a different account.');
    const record = {
      client_id: clientId, subject, access_token: data.access_token, refresh_token: data.refresh_token,
      scopes: granted, expires_at: Date.now() + data.expires_in * 1000,
    };
    await saveSession(record);
    console.log('ChatGPT authorization saved. Inference eligibility is verified only by a completed Klamp turn.');
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function signOut() {
  const record = await existingSession();
  if (!record?.refresh_token) { console.log('No local ChatGPT session.'); return; }
  // Retrieve OpenAI's current revocation endpoint, never send tokens to another host.
  let ok = false;
  try {
    const metadata = await request(issuer + '/.well-known/openid-configuration');
    if (metadata.ok) {
      const endpoint = new URL((await metadata.json()).revocation_endpoint);
      if (endpoint.origin === issuer && !endpoint.username && !endpoint.password) {
        const revoke = await request(endpoint, { method: 'POST', body: new URLSearchParams({
          token: record.refresh_token, token_type_hint: 'refresh_token', client_id: record.client_id,
        }) });
        ok = revoke.status === 200;
      }
    }
  } catch { /* Clear local tokens even when remote revocation is unconfirmed. */ }
  await saveSession({ client_id: record.client_id, subject: record.subject });
  console.log(ok ? 'ChatGPT session revoked and removed.' :
    'Local session removed. Remote revocation was not confirmed; disconnect Klamp in ChatGPT Settings.');
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [command, ...args] = process.argv.slice(2);
  const portArg = args.find((arg) => arg.startsWith('--port='));
  const port = portArg ? Number(portArg.slice(7)) : 1455;
  try {
    if (!['init', 'sign-in', 'sign-out'].includes(command) || args.some((arg) => arg !== portArg && arg !== '--new')
        || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Usage: node tools/chatgpt-plan.mjs init|sign-in [--port=1455] [--new]|sign-out');
    }
    await prepareDirectory();
    if (command === 'init') { await hostId(); console.log('Protected Klamp host ID is ready.'); }
    if (command === 'sign-in') await signIn(port, args.includes('--new'));
    if (command === 'sign-out') await signOut();
  } catch (err) {
    // Do not print exceptions from JSON/token parsing, which may contain credentials.
    const safe = /^(Usage:|OpenAI |ChatGPT |The selected |Credential |Invalid |Sign-in )|^Could not retrieve OpenAI /;
    console.error(err instanceof Error && safe.test(err.message) ? err.message :
      'Klamp ChatGPT setup failed. Check the protected directory, network, and callback port.');
    process.exitCode = 1;
  }
}
