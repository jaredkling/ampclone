import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  decryptSecretValue,
  deriveThreadToken,
  encryptSecretValue,
  isValidSecretName,
  redactValues,
  verifyThreadToken,
} from '../../server/src/secret-core.ts';

test('secret names are safe shell/environment identifiers', () => {
  assert.equal(isValidSecretName('github_token'), true);
  assert.equal(isValidSecretName('GITHUB_TOKEN'), true);
  assert.equal(isValidSecretName('_internal'), true);
  assert.equal(isValidSecretName('a1'), true);
  assert.equal(isValidSecretName(''), false);
  assert.equal(isValidSecretName('1token'), false);
  assert.equal(isValidSecretName('github-token'), false);
  assert.equal(isValidSecretName('github token'), false);
  assert.equal(isValidSecretName('x'.repeat(129)), false);
});

test('secret values round-trip through AES-256-GCM and are not stored in plaintext', () => {
  const key = crypto.randomBytes(32);
  const value = 'ghp_example_1234567890\nwith newline and ünïcode';
  const encrypted = encryptSecretValue(value, key);

  assert.notEqual(encrypted, value);
  assert.ok(!encrypted.includes('ghp_example'));
  assert.match(encrypted, /^v1\./);
  assert.equal(decryptSecretValue(encrypted, key), value);
});

test('decryption fails with the wrong key or tampered ciphertext', () => {
  const key = crypto.randomBytes(32);
  const other = crypto.randomBytes(32);
  const encrypted = encryptSecretValue('top-secret-value', key);
  assert.throws(() => decryptSecretValue(encrypted, other));

  const parts = encrypted.split('.');
  const ciphertext = Buffer.from(parts[3]!, 'base64url');
  ciphertext[0] ^= 1;
  parts[3] = ciphertext.toString('base64url');
  assert.throws(() => decryptSecretValue(parts.join('.'), key));
});

test('thread tokens are stable, distinct, and verified with the master key', () => {
  const key = crypto.randomBytes(32);
  const a = '11111111-2222-4333-8444-555555555555';
  const b = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  const tokenA = deriveThreadToken(key, a);
  assert.equal(tokenA, deriveThreadToken(key, a));
  assert.notEqual(tokenA, deriveThreadToken(key, b));
  assert.equal(verifyThreadToken(key, tokenA), a);
  assert.equal(verifyThreadToken(key, tokenA.slice(0, -1) + 'x'), null);
  assert.equal(verifyThreadToken(crypto.randomBytes(32), tokenA), null);
  assert.equal(verifyThreadToken(key, 'not-a-token'), null);
});

test('known secret values are redacted, longest first, without touching short strings', () => {
  const text = 'token=supersecrettoken and short=abc123 plus supersecret';
  const redacted = redactValues(text, [
    { name: 'SHORT', value: 'abc123' },
    { name: 'SHORT_PART', value: 'supersecret' },
    { name: 'LONG', value: 'supersecrettoken' },
  ]);
  assert.equal(
    redacted,
    'token=[redacted:LONG] and short=abc123 plus [redacted:SHORT_PART]',
  );
});
