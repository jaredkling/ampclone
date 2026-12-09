import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { isPublicAddress, startGuestProxy } from '../../server/src/guest-proxy.ts';

test('address classification blocks host, private, and special ranges', () => {
  const publicAddresses = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '104.18.3.115',
    '2606:4700::1111',
    '2a00:1450:4001:80b::200e',
    '::ffff:1.1.1.1',
  ];
  const blockedAddresses = [
    '0.0.0.0',
    '0.0.0.1',
    '10.0.2.2',
    '10.0.2.100',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.2.10',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '2001:db8::1',
    '2002:7f00:1::1',
    '64:ff9b::7f00:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
  ];
  for (const address of publicAddresses) {
    assert.equal(isPublicAddress(address), true, `${address} should be public`);
  }
  for (const address of blockedAddresses) {
    assert.equal(isPublicAddress(address), false, `${address} should be blocked`);
  }
  assert.equal(isPublicAddress('not-an-ip'), false);
});

function listen(server: http.Server | net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });
}

function proxyHttp(proxyPort: number, absoluteUrl: string, host: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: absoluteUrl,
        headers: { host },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectTunnel(proxyPort: number, authority: string) {
  return new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority },
    });
    req.on('connect', (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on('error', reject);
    req.end();
  });
}

test('proxy allows allowlisted targets, tunnels CONNECT, and denies private targets', async () => {
  const canary = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(req.url === '/canary' ? 'canary-ok' : 'not-found');
  });
  const canaryPort = await listen(canary);
  const allowProxy = await startGuestProxy({
    port: 0,
    allowedPorts: [80, 443, canaryPort],
    allowHosts: [`127.0.0.1:${canaryPort}`],
  });
  const denyProxy = await startGuestProxy({
    port: 0,
    allowedPorts: [80, 443, canaryPort],
  });

  try {
    const viaAllow = await proxyHttp(
      allowProxy.port,
      `http://127.0.0.1:${canaryPort}/canary`,
      `127.0.0.1:${canaryPort}`,
    );
    assert.equal(viaAllow.status, 200);
    assert.equal(viaAllow.body, 'canary-ok');

    const viaDeny = await proxyHttp(
      denyProxy.port,
      `http://127.0.0.1:${canaryPort}/canary`,
      `127.0.0.1:${canaryPort}`,
    );
    assert.equal(viaDeny.status, 403);
    assert.match(viaDeny.body, /Blocked private or special address/);

    const tunnel = await connectTunnel(allowProxy.port, `127.0.0.1:${canaryPort}`);
    assert.equal(tunnel.status, 200);
    const response = await new Promise<string>((resolve, reject) => {
      let buffer = '';
      tunnel.socket.setEncoding('utf8');
      tunnel.socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.includes('canary-ok')) resolve(buffer);
      });
      tunnel.socket.on('error', reject);
      tunnel.socket.write(
        `GET /canary HTTP/1.1\r\nHost: 127.0.0.1:${canaryPort}\r\nConnection: close\r\n\r\n`,
      );
    });
    assert.match(response, /200 OK/);
    assert.match(response, /canary-ok/);
    tunnel.socket.destroy();

    const blockedTunnel = await connectTunnel(denyProxy.port, `127.0.0.1:${canaryPort}`);
    assert.equal(blockedTunnel.status, 403);
    blockedTunnel.socket.destroy();

    const viaLocalhost = await proxyHttp(
      denyProxy.port,
      `http://localhost:${canaryPort}/canary`,
      `localhost:${canaryPort}`,
    );
    assert.equal(viaLocalhost.status, 403);
    assert.match(viaLocalhost.body, /Blocked private or special address/);

    const nonProxyRequest = await proxyHttp(denyProxy.port, '/canary', '127.0.0.1');
    assert.equal(nonProxyRequest.status, 400);

    const disallowedPort = await proxyHttp(
      allowProxy.port,
      'http://example.com:8080/',
      'example.com:8080',
    );
    assert.equal(disallowedPort.status, 403);
  } finally {
    await allowProxy.close();
    await denyProxy.close();
    canary.close();
  }
});
