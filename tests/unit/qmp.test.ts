import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { QmpClient } from '../../server/src/vm/qmp.ts';

test('QMP client negotiates, runs commands, surfaces errors, and times out', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ampclone-qmp-'));
  const socketPath = path.join(dir, 'qmp.sock');
  const seen: string[] = [];
  const server = net.createServer((socket) => {
    socket.write(
      `${JSON.stringify({ QMP: { version: { qemu: { major: 9, minor: 1, micro: 0 } }, capabilities: [] } })}\n`,
    );
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const command = JSON.parse(line) as {
          execute: string;
          arguments: Record<string, unknown>;
          id: string;
        };
        seen.push(command.execute);
        if (command.execute === 'qmp_capabilities') {
          socket.write(`${JSON.stringify({ return: {}, id: command.id })}\n`);
        } else if (command.execute === 'human-monitor-command') {
          socket.write(`${JSON.stringify({ return: 'saved', id: command.id })}\n`);
        } else if (command.execute === 'fail') {
          socket.write(
            `${JSON.stringify({ error: { class: 'GenericError', desc: 'no such device' }, id: command.id })}\n`,
          );
        } else if (command.execute === 'never') {
          // deliberately no response
        } else {
          socket.write(`${JSON.stringify({ return: {}, id: command.id })}\n`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));

  try {
    const qmp = await QmpClient.connect(socketPath);
    await qmp.negotiate();
    assert.equal(await qmp.hmp('savevm ampstate'), 'saved');
    await qmp.execute('quit', {}, 1000);
    await assert.rejects(() => qmp.execute('fail'), /no such device/);
    await assert.rejects(() => qmp.execute('never', {}, 100), /timed out/);
    qmp.close();
    assert.deepEqual(seen, ['qmp_capabilities', 'human-monitor-command', 'quit', 'fail', 'never']);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('QMP pending commands reject when the socket closes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ampclone-qmp-'));
  const socketPath = path.join(dir, 'qmp.sock');
  const server = net.createServer((socket) => {
    socket.write(`${JSON.stringify({ QMP: { version: { qemu: { major: 9, minor: 1, micro: 0 } }, capabilities: [] } })}\n`);
    socket.on('data', () => {
      // Read the command then drop the connection without responding.
      socket.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  try {
    const qmp = await QmpClient.connect(socketPath);
    await assert.rejects(() => qmp.execute('status', {}, 5000), /closed/);
    qmp.close();
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
