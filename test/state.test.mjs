import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claim, countToday, prStateDir, readResult, release, writeResult } from '../core/state.mjs';

test('state claim locking, token release, stale+failed reclaim, corrupt quarantine, and UTC counting', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-state-'));
  try {
    const repo = 'Owner/Repo';
    const c1 = claim(stateDir, repo, 1, 'sha1', 'poll');
    assert.ok(c1?.token);
    assert.equal(claim(stateDir, repo, 1, 'sha1', 'ci'), null);

    // Wrong token cannot release active claim
    release(stateDir, repo, 1, 'sha1', 'wrong-token');
    assert.equal(claim(stateDir, repo, 1, 'sha1', 'ci'), null);
    release(stateDir, repo, 1, 'sha1', c1.token);

    // Dead PID claim is reclaimed even when retryable failed result exists
    const staleDir = prStateDir(stateDir, repo, 2);
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'sha2.claim'), JSON.stringify({ pid: 9999999, startedAt: new Date().toISOString(), source: 'poll', token: 'dead' }));
    writeResult(stateDir, repo, 2, 'sha2', { status: 'failed', attempts: 1 });
    const c2 = claim(stateDir, repo, 2, 'sha2', 'ci', 3);
    assert.ok(c2?.token);
    release(stateDir, repo, 2, 'sha2', c2.token);

    // Exhausted failed result blocks reclaim
    fs.writeFileSync(path.join(staleDir, 'sha2b.claim'), JSON.stringify({ pid: 9999999, startedAt: new Date().toISOString(), source: 'poll', token: 'dead' }));
    writeResult(stateDir, repo, 2, 'sha2b', { status: 'failed', attempts: 3 });
    assert.equal(claim(stateDir, repo, 2, 'sha2b', 'ci', 3), null);

    // Corrupt result JSON is quarantined instead of throwing
    fs.writeFileSync(path.join(staleDir, 'sha-corrupt.result.json'), '{broken json');
    assert.equal(readResult(stateDir, repo, 2, 'sha-corrupt', () => {}), null);

    // Nested layout separates owner__x/y and owner/x__y without collision
    assert.notEqual(prStateDir(stateDir, 'owner__x/y', 1), prStateDir(stateDir, 'owner/x__y', 1));

    const now = new Date('2030-01-02T12:00:00.000Z');
    writeResult(stateDir, repo, 3, 'sha-done', { status: 'done', attempts: 1, startedAt: '2030-01-02T01:00:00.000Z' });
    writeResult(stateDir, repo, 4, 'sha-skip', { status: 'skipped', attempts: 0, startedAt: '2030-01-02T02:00:00.000Z' });
    writeResult(stateDir, repo, 5, 'sha-sup', { status: 'superseded', attempts: 0, startedAt: '2030-01-02T03:00:00.000Z' });
    writeResult(stateDir, repo, 6, 'sha-old', { status: 'done', attempts: 1, startedAt: '2030-01-01T23:59:59.000Z' });
    writeResult(stateDir, repo, 7, 'sha-today-fixed', {
      status: 'failed',
      attempts: 1,
      startedAt: '2030-01-02T04:00:00.000Z',
    });
    assert.equal(countToday(stateDir, repo, now), 2);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
