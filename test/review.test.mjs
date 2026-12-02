import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../core/config.mjs';
import { reviewIfEligible } from '../core/review.mjs';
import { readResult } from '../core/state.mjs';

function setupEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-rev-'));
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const prStateFile = path.join(dir, 'pr.json');
  const ghCallsFile = path.join(dir, 'gh-calls.log');
  const reviewCallsFile = path.join(dir, 'review-calls.log');
  const reviewBehaviorFile = path.join(dir, 'review-behavior.json');

  const fakeGh = path.join(binDir, 'gh');
  fs.writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghCallsFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prStateFile)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'api' && args[1]?.includes('/comments')) {
  process.stdout.write('');
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  const fakeReview = path.join(dir, 'fake-review-pr.mjs');
  fs.writeFileSync(
    fakeReview,
    `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(reviewCallsFile)}, JSON.stringify(args) + '\\n');
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(reviewBehaviorFile)}, 'utf8'));
const outIdx = args.indexOf('--out-dir');
const outDir = outIdx !== -1 ? args[outIdx + 1] : null;
if (behavior.sleepMs) {
  await new Promise((r) => setTimeout(r, behavior.sleepMs));
}
if (outDir && behavior.runJson) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'run.json'), JSON.stringify(behavior.runJson));
}
if (behavior.stdout) process.stdout.write(behavior.stdout);
process.exit(behavior.exitCode ?? 0);
`,
    { mode: 0o755 }
  );

  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}:${origPath}`;

  const config = validateConfig({
    schemaVersion: 1,
    defaults: {
      reviewScript: fakeReview,
      stateDir,
      maxChangedFiles: 100,
      dailyLimit: 2,
      debounceSec: 0,
      maxAttempts: 3,
      reviewTimeoutSec: 60,
    },
    profiles: {
      strict: {
        mainLane: 'oc-a',
        debateLane: 'oc-b',
        onFindings: 'block',
        onTooLarge: 'warn',
      },
    },
    repos: {
      'owner/repo': { profile: 'strict', trigger: 'both', authors: ['alice'] },
      'owner/ci-only': { profile: 'strict', trigger: 'ci', authors: ['alice'] },
    },
  });

  const setPR = (pr) => fs.writeFileSync(prStateFile, JSON.stringify(pr));
  const setReview = (b) => fs.writeFileSync(reviewBehaviorFile, JSON.stringify(b));
  const readGhCalls = () => fs.existsSync(ghCallsFile) ? fs.readFileSync(ghCallsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const readReviewCalls = () => fs.existsSync(reviewCallsFile) ? fs.readFileSync(reviewCallsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];

  const cleanup = () => {
    process.env.PATH = origPath;
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, stateDir, config, setPR, setReview, readGhCalls, readReviewCalls, cleanup };
}

const samplePR = {
  number: 10,
  url: 'https://github.com/owner/repo/pull/10',
  headRefOid: 'sha111',
  isDraft: false,
  isCrossRepository: false,
  author: { login: 'alice' },
  changedFiles: 5,
  state: 'OPEN',
};

test('reviewIfEligible handles trigger mismatch, done, already-reviewed, retries, and daily limit', async () => {
  const ctx = setupEnv();
  try {
    const mismatch = await reviewIfEligible({ config: ctx.config, repo: 'owner/ci-only', prNumber: 1, source: 'poll', log: () => {} });
    assert.equal(mismatch.outcome, 'trigger-mismatch');

    // Done with 1 P1 blocking finding
    ctx.setPR(samplePR);
    ctx.setReview({
      exitCode: 0,
      runJson: { stages: { final: { doc: { findings: [{ status: 'agreed', severity: 'blocking', axis: 'correctness' }] } } } },
    });
    const res1 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.deepEqual(res1, { outcome: 'done', counts: { p0: 0, p1: 1, p2: 0 } });
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha111').status, 'done');
    assert.ok(ctx.readGhCalls().some((a) => a.includes('state=failure')));

    // Exit 3 -> already-reviewed (also consumes 2nd daily slot)
    ctx.setPR({ ...samplePR, headRefOid: 'sha222' });
    ctx.setReview({ exitCode: 3 });
    const res2 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'ci', log: () => {} });
    assert.equal(res2.outcome, 'done');
    assert.equal(res2.reason, 'already-reviewed');

    // Daily limit = 2 now reached -> does not spawn
    ctx.setPR({ ...samplePR, headRefOid: 'sha333' });
    const beforeCalls = ctx.readReviewCalls().length;
    const res3 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(res3.outcome, 'daily-limit');
    assert.equal(ctx.readReviewCalls().length, beforeCalls);
  } finally {
    ctx.cleanup();
  }
});

test('reviewIfEligible retries up to maxAttempts then stops and sets error status', async () => {
  const ctx = setupEnv();
  try {
    ctx.setPR({ ...samplePR, headRefOid: 'sha-fail' });
    ctx.setReview({ exitCode: 1 });
    for (let i = 1; i <= 3; i += 1) {
      const r = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
      assert.equal(r.outcome, 'failed');
      assert.equal(r.attempts, i);
    }
    const r4 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(r4.outcome, 'already-handled');
    assert.ok(ctx.readGhCalls().some((a) => a.includes('state=error')));
  } finally {
    ctx.cleanup();
  }
});

test('reviewIfEligible cancels and marks superseded when head changes mid-run', async () => {
  const ctx = setupEnv();
  try {
    ctx.setPR({ ...samplePR, headRefOid: 'sha-old' });
    ctx.setReview({ exitCode: 0, sleepMs: 4000 });

    setTimeout(() => {
      ctx.setPR({ ...samplePR, headRefOid: 'sha-new' });
    }, 120);

    const r = await reviewIfEligible({
      config: ctx.config,
      repo: 'owner/repo',
      prNumber: 10,
      source: 'poll',
      watchIntervalMs: 50,
      log: () => {},
    });
    assert.equal(r.outcome, 'superseded');
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha-old').status, 'superseded');
  } finally {
    ctx.cleanup();
  }
});

test('concurrent calls on same sha only spawn once, and dryRun writes no result', async () => {
  const ctx = setupEnv();
  try {
    ctx.setPR({ ...samplePR, headRefOid: 'sha-conc' });
    ctx.setReview({ exitCode: 0, sleepMs: 300, stdout: 'preview review' });

    const [a, b] = await Promise.all([
      reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', dryRun: true, log: () => {} }),
      reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'ci', dryRun: true, log: () => {} }),
    ]);

    const outcomes = [a.outcome, b.outcome].sort();
    assert.deepEqual(outcomes, ['claimed-elsewhere', 'dry-run-ok']);
    assert.equal(ctx.readReviewCalls().length, 1);
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha-conc'), null);
  } finally {
    ctx.cleanup();
  }
});

test('too-large PR skips review, sets warn status, and posts split advice once', async () => {
  const ctx = setupEnv();
  try {
    ctx.setPR({ ...samplePR, headRefOid: 'sha-huge', changedFiles: 150 });
    const r1 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.deepEqual(r1, { outcome: 'skipped', reason: 'too-large' });
    assert.equal(ctx.readReviewCalls().length, 0);
    assert.ok(ctx.readGhCalls().some((a) => a.includes('state=success') && a.some((x) => x.includes('150 files'))));
    assert.equal(ctx.readGhCalls().filter((a) => a[0] === 'pr' && a[1] === 'comment').length, 1);

    const r2 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(r2.outcome, 'already-handled');
    assert.equal(ctx.readGhCalls().filter((a) => a[0] === 'pr' && a[1] === 'comment').length, 1);
  } finally {
    ctx.cleanup();
  }
});
