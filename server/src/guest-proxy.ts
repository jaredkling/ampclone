import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { shellQuote } from './util.js';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';

/**
 * Egress proxy for sandboxed guests.
 *
 * QEMU user-mode networking normally maps 10.0.2.2 to the host, which lets a
 * guest reach host services (including this app). We run thread VMs with
 * `restrict=on`, which blocks that mapping and all direct egress, and expose
 * only this proxy through an explicit QEMU `guestfwd` rule.
 *
 * The proxy allows HTTP/HTTPS to public addresses only. It resolves DNS on the
 * host, validates every resolved address, and connects to the validated IP to
 * avoid DNS-rebinding SSRF. Loopback, link-local, private, CGNAT, metadata, and
 * documentation ranges are rejected.
 */

const MAX_HEADER_BYTES = 64 * 1024;
const DNS_TIMEOUT_MS = 5000;
const UPSTREAM_IDLE_MS = 120_000;
const TUNNEL_IDLE_MS = 10 * 60_000;

const blocked = new net.BlockList();
const block4 = (network: string, prefix: number) =>
  blocked.addSubnet(network, prefix, 'ipv4');
const block6 = (network: string, prefix: number) =>
  blocked.addSubnet(network, prefix, 'ipv6');

// IPv4 non-public ranges.
block4('0.0.0.0', 8);
block4('10.0.0.0', 8);
block4('100.64.0.0', 10);
block4('127.0.0.0', 8);
block4('169.254.0.0', 16);
block4('172.16.0.0', 12);
block4('192.0.0.0', 24);
block4('192.0.2.0', 24);
block4('192.168.0.0', 16);
block4('198.18.0.0', 15);
block4('198.51.100.0', 24);
block4('203.0.113.0', 24);
block4('224.0.0.0', 4);
block4('240.0.0.0', 4);
block4('255.255.255.255', 32);

// IPv6 special/transition ranges that must never be used to reach host services.
block6('::', 128);
block6('::1', 128);
block6('fc00::', 7);
block6('fe80::', 10);
block6('ff00::', 8);
block6('2001:db8::', 32);
block6('2001::', 32);
block6('2002::', 16);
block6('64:ff9b::', 96);
// Do NOT add ::ffff:0:0/96 here: Node's BlockList then treats every IPv4
// lookup as matching. IPv4-mapped IPv6 is handled explicitly below.

/** Returns true only for globally routable, non-special addresses. */
export function isPublicAddress(address: string): boolean {
  const addr = address.trim().toLowerCase();
  if (net.isIPv4(addr)) {
    return !blocked.check(addr, 'ipv4');
  }
  if (net.isIPv6(addr)) {
    // IPv4-mapped addresses must be evaluated as IPv4, both dotted
    // (::ffff:127.0.0.1) and hexadecimal (::ffff:7f00:1) forms.
    const dotted = addr.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (dotted?.[1]) return isPublicAddress(dotted[1]);
    const hex = addr.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex?.[1] && hex[2]) {
      const hi = Number.parseInt(hex[1], 16);
      const lo = Number.parseInt(hex[2], 16);
      return isPublicAddress(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    if (blocked.check(addr, 'ipv6')) return false;
    // Only allow global unicast space; ULA/link-local are already blocked.
    return /^2[0-9a-f]{3}:/.test(addr) || /^3[0-9a-f]{3}:/.test(addr);
  }
  return false;
}

export interface GuestProxyOptions {
  port?: number;
  allowedPorts?: number[];
  /** Exact "host:port" overrides. Intended for tests only. */
  allowHosts?: string[];
  /** Dangerous escape hatch for local development. Default false. */
  allowPrivate?: boolean;
}

export interface GuestProxyHandle {
  port: number;
  close: () => Promise<void>;
}

/**
 * QEMU's `guestfwd ... -tcp:host:port` keeps ONE host connection for the
 * lifetime of the VM. That is unsuitable for an HTTP proxy (and breaks when
 * the app restarts). `-cmd:command` spawns a fresh process per guest
 * connection, so use a tiny stdio<->TCP bridge script instead.
 */
export async function createGuestfwdBridge(port: number): Promise<string> {
  const dir = path.join(os.tmpdir(), `ampclone-guestfwd-${process.getuid?.() ?? 0}`);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `bridge-${port}.sh`);
  const code =
    `const net=require("net");` +
    `const s=net.connect(${port},"127.0.0.1");` +
    `process.stdin.pipe(s);s.pipe(process.stdout);` +
    `process.stdin.on("end",()=>s.end());` +
    `s.on("close",()=>process.exit(0));` +
    `s.on("error",()=>process.exit(1));`;
  const script = `#!/bin/sh\nexec ${shellQuote(process.execPath)} -e ${shellQuote(code)}\n`;
  await fs.writeFile(file, script, { mode: 0o755 });
  await fs.chmod(file, 0o755);
  return file;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function stripHopByHop(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const result: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!value) continue;
    if (HOP_BY_HOP.has(key.toLowerCase())) continue;
    result[key] = value;
  }
  return result;
}

function normalizeHostname(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

function parseAuthority(authority: string): { hostname: string; port: number } | null {
  if (!authority) return null;
  const idx = authority.lastIndexOf(':');
  if (idx === -1) return { hostname: normalizeHostname(authority), port: 443 };
  const hostname = normalizeHostname(authority.slice(0, idx));
  const port = Number(authority.slice(idx + 1));
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { hostname, port };
}

interface LookupAddress {
  address: string;
  family: number;
}

async function lookupWithTimeout(hostname: string): Promise<LookupAddress[]> {
  const lookup = dns.lookup(hostname, { all: true, verbatim: true });
  return Promise.race([
    lookup,
    new Promise<LookupAddress[]>((_, reject) =>
      setTimeout(() => reject(new Error('DNS lookup timed out')), DNS_TIMEOUT_MS),
    ),
  ]);
}

interface AuthorizedTarget {
  hostname: string;
  port: number;
  address: string;
  family: 4 | 6;
}

function deny(res: http.ServerResponse | Socket, message: string, status = 403): void {
  if (res instanceof http.ServerResponse) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`${message}\n`);
    return;
  }
  res.end(`HTTP/1.1 ${status} Forbidden\r\nConnection: close\r\n\r\n${message}\n`);
}

export async function startGuestProxy(
  opts: GuestProxyOptions = {},
): Promise<GuestProxyHandle> {
  const allowedPorts = new Set(opts.allowedPorts ?? [80, 443]);
  const allowHosts = new Set((opts.allowHosts ?? []).map((h) => h.toLowerCase()));
  const allowPrivate = opts.allowPrivate === true;

  const authorize = async (
    hostname: string,
    port: number,
  ): Promise<AuthorizedTarget | string> => {
    const host = normalizeHostname(hostname);
    if (!host || host.includes('/') || host.includes('\0')) return 'Invalid target host';
    if (!allowedPorts.has(port)) return `Port ${port} is not allowed (only ${[...allowedPorts].join(', ')})`;
    if (allowHosts.has(`${host}:${port}`)) {
      return { hostname: host, port, address: host, family: net.isIPv6(host) ? 6 : 4 };
    }
    if (allowPrivate) {
      return { hostname: host, port, address: host, family: net.isIPv6(host) ? 6 : 4 };
    }

    let addresses: { address: string; family: number }[];
    if (net.isIP(host)) {
      addresses = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    } else {
      try {
        addresses = await lookupWithTimeout(host);
      } catch (err) {
        return `DNS lookup failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    if (addresses.length === 0) return 'DNS lookup returned no addresses';
    // If any address is non-public, reject; mixed answers are a rebinding risk.
    for (const candidate of addresses) {
      if (!isPublicAddress(candidate.address)) {
        return `Blocked private or special address: ${candidate.address}`;
      }
    }
    const chosen = addresses[0]!;
    return {
      hostname: host,
      port,
      address: chosen.address,
      family: chosen.family === 6 ? 6 : 4,
    };
  };

  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    const rawUrl = req.url ?? '';
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Ampclone guest proxy expects an absolute HTTP URL (configure HTTP_PROXY).\n');
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Only http:// forwarding is supported; HTTPS uses CONNECT.\n');
      return;
    }
    const host = normalizeHostname(target.hostname);
    const port = target.port ? Number(target.port) : 80;

    void (async () => {
      const authorized = await authorize(host, port);
      if (typeof authorized === 'string') {
        console.warn(`[guest-proxy] denied http ${host}:${port} — ${authorized}`);
        deny(res, authorized);
        return;
      }
      const headers = stripHopByHop(req.headers);
      headers.host = target.host;
      const upstream = http.request(
        {
          host: authorized.address,
          family: authorized.family,
          port,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
          agent: false,
          timeout: UPSTREAM_IDLE_MS,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, stripHopByHop(upstreamRes.headers));
          upstreamRes.pipe(res);
        },
      );
      upstream.on('timeout', () => upstream.destroy(new Error('upstream timeout')));
      upstream.on('error', (err) => {
        if (!res.headersSent) deny(res, `Upstream error: ${err.message}`, 502);
        else res.destroy();
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    })();
  });

  server.on('connect', (req, rawSocket, head) => {
    const clientSocket = rawSocket as unknown as Socket;
    const parsed = parseAuthority(req.url ?? '');
    clientSocket.pause();
    void (async () => {
      if (!parsed) {
        deny(clientSocket, 'Invalid CONNECT target', 400);
        return;
      }
      const authorized = await authorize(parsed.hostname, parsed.port);
      if (typeof authorized === 'string') {
        console.warn(
          `[guest-proxy] denied CONNECT ${parsed.hostname}:${parsed.port} — ${authorized}`,
        );
        deny(clientSocket, authorized);
        return;
      }

      const upstream = net.connect({
        host: authorized.address,
        port: authorized.port,
        family: authorized.family,
      });
      const fail = (reason: string) => {
        if (upstream.destroyed) return;
        deny(clientSocket, `Upstream error: ${reason}`, 502);
        upstream.destroy();
      };
      upstream.once('error', (err) => fail(err.message));
      upstream.once('connect', () => {
        clientSocket.write(
          'HTTP/1.1 200 Connection Established\r\nProxy-Agent: ampclone-guest-proxy\r\n\r\n',
        );
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
        clientSocket.resume();
        clientSocket.setTimeout(TUNNEL_IDLE_MS, () => {
          clientSocket.destroy();
          upstream.destroy();
        });
        upstream.setTimeout(TUNNEL_IDLE_MS, () => {
          clientSocket.destroy();
          upstream.destroy();
        });
      });
      clientSocket.on('error', () => upstream.destroy());
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    })();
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
            `Guest egress proxy port ${opts.port} is already in use. ` +
              'Set GUEST_PROXY_PORT to a free loopback port.',
          ),
        );
        return;
      }
      reject(err);
    });
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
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
