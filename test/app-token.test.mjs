import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildGitHubAuthEnv, createAppJwt, createAuthEnvProvider, fetchInstallationToken } from '../core/app-token.mjs';

test('createAppJwt signs verifiable RS256 JWT and rejects missing params', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const jwt = createAppJwt({ appId: '42', privateKeyPem: pem, nowSec: 1_700_000_000 });

  const parts = jwt.split('.');
  assert.equal(parts.length, 3);
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  assert.equal(payload.iss, '42');
  assert.equal(payload.exp - payload.iat, 600);
  assert.equal(
    crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url')),
    true
  );

  assert.throws(() => createAppJwt({ appId: '', privateKeyPem: pem }), /appId/);
  assert.throws(() => createAppJwt({ appId: '42', privateKeyPem: '' }), /privateKeyPem/);
});

test('createAuthEnvProvider caches, refreshes near expiry, invalidates, and surfaces errors', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-app-'));
  const keyFile = path.join(dir, 'app.pem');
  fs.writeFileSync(keyFile, pem, { mode: 0o600 });

  let fetchCalls = 0;
  let mode = 'normal';
  const mockFetch = async (url, init) => {
    fetchCalls += 1;
    assert.match(url, /\/app\/installations\/99\/access_tokens$/);
    assert.match(init.headers.Authorization, /^Bearer /);
    if (mode === 'http-error') {
      return { ok: false, status: 401, text: async () => 'Bad credentials' };
    }
    if (mode === 'missing-token') {
      return { ok: true, json: async () => ({ expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString() }) };
    }
    const ttlMs = mode === 'short' ? 60_000 : 30 * 60 * 1000;
    return {
      ok: true,
      json: async () => ({
        token: `tok-${fetchCalls}`,
        expires_at: mode === 'bad-date' ? 'not-a-date' : new Date(Date.now() + ttlMs).toISOString(),
      }),
    };
  };

  try {
    // Long-lived token is cached
    const provider = createAuthEnvProvider(
      { mode: 'github-app', appId: '42', installationId: '99', privateKeyPath: keyFile },
      { fetchImpl: mockFetch }
    );
    assert.equal((await provider()).GH_TOKEN, 'tok-1');
    assert.equal((await provider()).GH_TOKEN, 'tok-1');
    assert.equal(fetchCalls, 1);

    // invalidate() forces fresh fetch
    provider.invalidate();
    mode = 'short';
    assert.equal((await provider()).GH_TOKEN, 'tok-2');
    assert.equal(fetchCalls, 2);

    // Short-lived (< 5 min left) automatically refreshes on next call
    mode = 'normal';
    assert.equal((await provider()).GH_TOKEN, 'tok-3');
    assert.equal(fetchCalls, 3);

    // Bad expires_at falls back safely
    mode = 'bad-date';
    const resBadDate = await provider({ forceRefresh: true });
    assert.equal(resBadDate.GH_TOKEN, 'tok-4');

    // HTTP error & missing token throw clearly
    mode = 'http-error';
    await assert.rejects(() => provider({ forceRefresh: true }), /401/);
    mode = 'missing-token';
    await assert.rejects(() => provider({ forceRefresh: true }), /missing token/);

    // Missing PEM file throws clearly
    await assert.rejects(
      () => fetchInstallationToken({ appId: '42', installationId: '99', privateKeyPath: path.join(dir, 'nope.pem'), fetchImpl: mockFetch }),
      /Failed to read GitHub App private key/
    );

    const ghProvider = createAuthEnvProvider({ mode: 'gh' });
    assert.equal(await ghProvider(), null);

    const gitEnv = buildGitHubAuthEnv('tok-x');
    assert.equal(gitEnv.GH_TOKEN, 'tok-x');
    assert.equal(gitEnv.GIT_CONFIG_COUNT, '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
