import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('guest helper is valid Python and embeds the guest broker URL', async (t) => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'pipe' });
  } catch {
    t.skip('python3 is not installed on the host');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klamp-secret-helper-'));
  try {
    process.env.DATA_DIR = dir;
    const { secretClientScript } = await import('../../server/src/secrets.ts');
    const script = secretClientScript('http://10.0.2.100:3127');
    assert.match(script, /DEFAULT_URL = "http:\/\/10\.0\.2\.100:3127"/);
    assert.ok(script.startsWith('#!/usr/bin/env python3'));
    assert.ok(!script.includes('__KLAMP_SECRETS_URL__'));

    const file = path.join(dir, 'klamp-secret');
    fs.writeFileSync(file, script, { mode: 0o755 });
    execFileSync('python3', ['-m', 'py_compile', file], { stdio: 'pipe' });
    assert.ok(fs.existsSync(path.join(dir, '__pycache__')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
