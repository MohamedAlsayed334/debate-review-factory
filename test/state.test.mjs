import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { claim, countToday, readResult, release, writeResult } from '../core/state.mjs';

test('state claim locking, stale reclaim, and daily UTC counting', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-state-'));
  try {
    const repo = 'owner/repo';
    assert.equal(claim(stateDir, repo, 1, 'sha1', 'poll'), true);
    assert.equal(claim(stateDir, repo, 1, 'sha1', 'ci'), false);

    // Dead PID claim is reclaimed
    const staleFile = path.join(stateDir, 'owner__repo', '2', 'sha2.claim');
    fs.mkdirSync(path.dirname(staleFile), { recursive: true });
    fs.writeFileSync(staleFile, JSON.stringify({ pid: 9999999, startedAt: new Date().toISOString(), source: 'poll' }));
    assert.equal(claim(stateDir, repo, 2, 'sha2', 'ci'), true);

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
    assert.equal(readResult(stateDir, repo, 3, 'sha-done').status, 'done');

    release(stateDir, repo, 1, 'sha1');
    release(stateDir, repo, 2, 'sha2');
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
