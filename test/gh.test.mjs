import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isTransientGhError, runGh } from '../core/gh.mjs';

function setupFakeGh(script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-gh-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const ghPath = path.join(binDir, 'gh');
  const callsFile = path.join(dir, 'calls.txt');
  fs.writeFileSync(ghPath, script.replaceAll('__CALLS_FILE__', callsFile), { mode: 0o755 });
  fs.writeFileSync(callsFile, '0');

  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH}` };
  const readCalls = () => Number(fs.readFileSync(callsFile, 'utf8').trim() || '0');

  return {
    dir,
    env,
    callsFile,
    readCalls,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function fakeGhScript({ failUntil = 0, stderr = '' }) {
  return `#!/usr/bin/env node
const fs = require('node:fs');
const callsFile = ${JSON.stringify('__CALLS_FILE__')};
let calls = Number(fs.readFileSync(callsFile, 'utf8').trim() || '0');
calls += 1;
fs.writeFileSync(callsFile, String(calls));
if (calls <= ${failUntil}) {
  process.stderr.write(${JSON.stringify(stderr)});
  process.exit(1);
}
process.stdout.write(JSON.stringify({ ok: true, calls }));
`;
}

test('isTransientGhError recognizes network/5xx failures but not auth, not-found, or ENOENT', () => {
  assert.equal(isTransientGhError(new Error('TLS handshake timeout')), true);
  assert.equal(isTransientGhError(new Error('HTTP 503: Service Unavailable')), true);
  assert.equal(isTransientGhError(new Error('transient 503')), true);
  assert.equal(isTransientGhError(new Error('503 Service Unavailable')), true);
  assert.equal(isTransientGhError(new Error('dial tcp: i/o timeout')), true);
  assert.equal(isTransientGhError({ code: 'ECONNRESET', message: 'socket hang up' }), true);
  assert.equal(isTransientGhError({ stderr: 'fatal: unable to access: 502 Bad Gateway' }), true);
  assert.equal(isTransientGhError({ stderr: 'HTTP 504: Gateway Timeout' }), true);
  assert.equal(isTransientGhError({ code: 503, message: '' }), true);

  assert.equal(isTransientGhError(new Error('HTTP 401: Bad credentials')), false);
  assert.equal(isTransientGhError(new Error('HTTP 403: Resource not accessible')), false);
  assert.equal(isTransientGhError(new Error('HTTP 404: Not Found')), false);
  assert.equal(isTransientGhError(new Error('HTTP 404: repos/o/r/pulls/503')), false);
  assert.equal(isTransientGhError(new Error('HTTP 422: Validation Failed')), false);
  assert.equal(isTransientGhError(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })), false);
  assert.equal(isTransientGhError({ code: 127, message: 'gh: command not found' }), false);
  assert.equal(isTransientGhError(null), false);
});

test('runGh retries transient failures and succeeds on attempt 3 with exponential backoff', async () => {
  const ctx = setupFakeGh(fakeGhScript({ failUntil: 2, stderr: 'TLS handshake timeout' }));
  try {
    const delays = [];
    const result = await runGh(['api', 'repos/o/r/pulls'], {
      env: ctx.env,
      maxAttempts: 3,
      baseDelayMs: 5,
      sleep: async (ms) => { delays.push(ms); },
    });

    assert.equal(JSON.parse(result.stdout).calls, 3);
    assert.equal(ctx.readCalls(), 3);
    assert.deepEqual(delays, [5, 10]);
  } finally {
    ctx.cleanup();
  }
});

test('runGh does not retry non-transient 404/exit-1 errors', async () => {
  const ctx = setupFakeGh(fakeGhScript({ failUntil: Number.MAX_SAFE_INTEGER, stderr: 'HTTP 404: Not Found' }));
  try {
    let sleepCalls = 0;
    await assert.rejects(
      () => runGh(['api', 'repos/o/r/pulls'], {
        env: ctx.env,
        maxAttempts: 3,
        baseDelayMs: 5,
        sleep: async () => { sleepCalls += 1; },
      }),
      /exited 1.*HTTP 404: Not Found/s
    );

    assert.equal(ctx.readCalls(), 1);
    assert.equal(sleepCalls, 0);
  } finally {
    ctx.cleanup();
  }
});
