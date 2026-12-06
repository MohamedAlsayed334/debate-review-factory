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
  const ghBehaviorFile = path.join(dir, 'gh-behavior.json');
  const reviewCallsFile = path.join(dir, 'review-calls.log');
  const reviewBehaviorFile = path.join(dir, 'review-behavior.json');
  fs.writeFileSync(ghBehaviorFile, JSON.stringify({ failStatusCount: 0 }));

  const fakeGh = path.join(binDir, 'gh');
  fs.writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghCallsFile)}, JSON.stringify(args) + '\\n');
const ghB = JSON.parse(fs.readFileSync(${JSON.stringify(ghBehaviorFile)}, 'utf8'));
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prStateFile)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'api' && args.some((x) => x.includes('/statuses/')) && ghB.failStatusCount > 0 && !args.includes('state=pending')) {
  ghB.failStatusCount -= 1;
  fs.writeFileSync(${JSON.stringify(ghBehaviorFile)}, JSON.stringify(ghB));
  process.stderr.write('transient 503');
  process.exit(1);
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
      dailyLimit: 3,
      debounceSec: 0,
      maxAttempts: 3,
      stageTimeoutSec: 60,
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
  const setGhBehavior = (b) => fs.writeFileSync(ghBehaviorFile, JSON.stringify(b));
  const readGhCalls = () => (fs.existsSync(ghCallsFile) ? fs.readFileSync(ghCallsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const readReviewCalls = () => (fs.existsSync(reviewCallsFile) ? fs.readFileSync(reviewCallsFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

  const cleanup = () => {
    process.env.PATH = origPath;
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return { dir, stateDir, config, fakeReview, setPR, setReview, setGhBehavior, readGhCalls, readReviewCalls, cleanup };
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

test('draft->ready on same SHA reviews PR, and already-handled SHA skips debounce sleep', async () => {
  const ctx = setupEnv();
  try {
    ctx.config.defaults.debounceSec = 60;
    let sleepCalls = 0;
    const sleep = async () => { sleepCalls += 1; };

    ctx.setPR({ ...samplePR, isDraft: true });
    const draftRes = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', sleep, log: () => {} });
    assert.deepEqual(draftRes, { outcome: 'skipped', reason: 'draft' });
    assert.equal(sleepCalls, 0);

    // Ready for review on the same SHA -> proceeds and debounces once
    ctx.setPR({ ...samplePR, isDraft: false });
    ctx.setReview({
      exitCode: 0,
      runJson: { pr: { head: 'sha111' }, stages: { main: { doc: { findings: [] } }, debate: { doc: { new_findings: [] } } } },
    });
    const readyRes = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', sleep, log: () => {} });
    assert.deepEqual(readyRes, { outcome: 'done', counts: { p0: 0, p1: 0, p2: 0 } });
    assert.equal(sleepCalls, 1);

    const reviewCalls = ctx.readReviewCalls();
    const lastCall = reviewCalls[reviewCalls.length - 1];
    assert.ok(!lastCall.includes('--min-confidence'));
    assert.ok(!lastCall.includes('--contested'));

    // Next poll for already-done SHA does NOT sleep
    const repeatRes = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', sleep, log: () => {} });
    assert.equal(repeatRes.outcome, 'already-handled');
    assert.equal(sleepCalls, 1);

    // An explicit profile policy is forwarded to the skill.
    ctx.config.profiles.strict.minConfidence = 0.8;
    ctx.config.profiles.strict.contested = 'drop';
    ctx.setPR({ ...samplePR, headRefOid: 'sha222' });
    ctx.setReview({
      exitCode: 0,
      runJson: { pr: { head: 'sha222' }, stages: { main: { doc: { findings: [] } }, debate: { doc: { new_findings: [] } } } },
    });
    const explicitRes = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', sleep, log: () => {} });
    assert.deepEqual(explicitRes, { outcome: 'done', counts: { p0: 0, p1: 0, p2: 0 } });
    const explicitCall = ctx.readReviewCalls().at(-1);
    assert.equal(explicitCall[explicitCall.indexOf('--min-confidence') + 1], '0.8');
    assert.equal(explicitCall[explicitCall.indexOf('--contested') + 1], 'drop');
  } finally {
    ctx.cleanup();
  }
});

test('exit 3 sets terminal success status, and outbox reconciles failed status posts', async () => {
  const ctx = setupEnv();
  try {
    // Exit 3 posts pending then success
    ctx.setPR({ ...samplePR, headRefOid: 'sha-exit3' });
    ctx.setReview({ exitCode: 3 });
    const rExit3 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'ci', log: () => {} });
    assert.equal(rExit3.outcome, 'done');
    assert.equal(rExit3.reason, 'already-reviewed');
    const exit3Statuses = ctx.readGhCalls().filter((a) => a.some((x) => x.includes('sha-exit3')));
    assert.ok(exit3Statuses.some((a) => a.includes('state=pending')));
    assert.ok(exit3Statuses.some((a) => a.includes('state=success')));

    // Outbox reconciles when final status call fails across all retry attempts
    ctx.setPR({ ...samplePR, headRefOid: 'sha-outbox' });
    ctx.setGhBehavior({ failStatusCount: 3 });
    ctx.setReview({
      exitCode: 0,
      runJson: { stages: { final: { doc: { findings: [{ status: 'agreed', severity: 'blocking', axis: 'security' }] } } } },
    });
    const r1 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.deepEqual(r1, { outcome: 'done', counts: { p0: 1, p1: 0, p2: 0 } });
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha-outbox').statusPosted, false);

    // Second poll reconciles failure status without re-running review-pr
    const beforeCalls = ctx.readReviewCalls().length;
    const r2 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(r2.outcome, 'already-handled');
    assert.equal(ctx.readReviewCalls().length, beforeCalls);
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha-outbox').statusPosted, true);
    assert.ok(ctx.readGhCalls().some((a) => a.some((x) => x.includes('sha-outbox')) && a.includes('state=failure')));
  } finally {
    ctx.cleanup();
  }
});

test('missing reviewScript throws before posting pending, and head TOCTOU marks superseded', async () => {
  const ctx = setupEnv();
  try {
    ctx.setPR({ ...samplePR, headRefOid: 'sha-missing-script' });
    const brokenCfg = structuredClone(ctx.config);
    brokenCfg.defaults.reviewScript = path.join(ctx.dir, 'does-not-exist.mjs');
    await assert.rejects(
      () => reviewIfEligible({ config: brokenCfg, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} }),
      /reviewScript not found/
    );
    assert.equal(ctx.readGhCalls().length, 0);

    // Head TOCTOU inside run.json
    ctx.setPR({ ...samplePR, headRefOid: 'sha-toctou' });
    ctx.setReview({
      exitCode: 0,
      runJson: { pr: { head: 'sha-other' }, stages: { main: { doc: { findings: [] } }, debate: { doc: { new_findings: [] } } } },
    });
    const r = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(r.outcome, 'superseded');
    assert.ok(ctx.readGhCalls().some((a) => a.some((x) => x.includes('sha-toctou')) && a.includes('state=error')));
  } finally {
    ctx.cleanup();
  }
});

test('retries up to maxAttempts, enforces daily limit, cancels mid-run, dedupes concurrent, and handles too-large', async () => {
  const ctx = setupEnv();
  try {
    // Retries
    ctx.setPR({ ...samplePR, headRefOid: 'sha-fail' });
    ctx.setReview({ exitCode: 1 });
    for (let i = 1; i <= 3; i += 1) {
      const r = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
      assert.equal(r.outcome, 'failed');
      assert.equal(r.attempts, i);
    }
    assert.equal((await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} })).outcome, 'already-handled');
    assert.ok(ctx.readGhCalls().some((a) => a.includes('state=error')));

    // Mid-run PR converted to draft cancels and sets error status
    ctx.setPR({ ...samplePR, headRefOid: 'sha-cancel' });
    ctx.setReview({ exitCode: 0, sleepMs: 4000 });
    setTimeout(() => ctx.setPR({ ...samplePR, headRefOid: 'sha-cancel', isDraft: true }), 120);
    const rSup = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', watchIntervalMs: 50, log: () => {} });
    assert.equal(rSup.outcome, 'superseded');
    assert.ok(ctx.readGhCalls().some((a) => a.some((x) => x.includes('sha-cancel')) && a.includes('state=error')));

    // Concurrent calls on same sha spawn once; dryRun writes no result
    ctx.setPR({ ...samplePR, headRefOid: 'sha-conc' });
    ctx.setReview({ exitCode: 0, sleepMs: 300, stdout: 'preview review' });
    const [a, b] = await Promise.all([
      reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', dryRun: true, log: () => {} }),
      reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'ci', dryRun: true, log: () => {} }),
    ]);
    assert.deepEqual([a.outcome, b.outcome].sort(), ['claimed-elsewhere', 'dry-run-ok']);
    assert.equal(readResult(ctx.stateDir, 'owner/repo', 10, 'sha-conc'), null);

    // Too-large PR posts split comment once and warns
    ctx.setPR({ ...samplePR, headRefOid: 'sha-huge', changedFiles: 150 });
    const rHuge = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.deepEqual(rHuge, { outcome: 'skipped', reason: 'too-large' });
    assert.equal(ctx.readGhCalls().filter((a) => a[0] === 'pr' && a[1] === 'comment').length, 1);
    const rHuge2 = await reviewIfEligible({ config: ctx.config, repo: 'owner/repo', prNumber: 10, source: 'poll', log: () => {} });
    assert.equal(rHuge2.outcome, 'already-handled');
    assert.equal(ctx.readGhCalls().filter((a) => a[0] === 'pr' && a[1] === 'comment').length, 1);
  } finally {
    ctx.cleanup();
  }
});

test('github-app mode persists checkRunId across retries and updates the same check run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-app-rev-'));
  const binDir = path.join(dir, 'bin');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(binDir, { recursive: true });
  const ghCallsFile = path.join(dir, 'gh.log');
  const prFile = path.join(dir, 'pr.json');
  const revScript = path.join(dir, 'rev.mjs');
  const exitFile = path.join(dir, 'exit.txt');
  fs.writeFileSync(exitFile, '1');
  fs.writeFileSync(prFile, JSON.stringify({ ...samplePR, headRefOid: 'sha-cr' }));
  fs.writeFileSync(
    revScript,
    `import fs from 'node:fs';
import path from 'node:path';
const code = Number(fs.readFileSync(${JSON.stringify(exitFile)}, 'utf8').trim());
const outIdx = process.argv.indexOf('--out-dir');
if (code === 0 && outIdx !== -1) {
  const out = process.argv[outIdx + 1];
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify({ stages: { main: { doc: { findings: [] } }, debate: { doc: { new_findings: [] } } } }));
}
process.exit(code);
`
  );

  const fakeGh = path.join(binDir, 'gh');
  fs.writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(ghCallsFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(fs.readFileSync(${JSON.stringify(prFile)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'api' && args.includes('repos/owner/repo/check-runs')) {
  process.stdout.write(JSON.stringify({ id: 555 }));
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  const origPath = process.env.PATH;
  process.env.PATH = `${binDir}:${origPath}`;

  try {
    const config = validateConfig({
      schemaVersion: 1,
      defaults: { reviewScript: revScript, stateDir, debounceSec: 0, dailyLimit: 5, maxAttempts: 3, stageTimeoutSec: 60, reviewTimeoutSec: 60 },
      identity: { mode: 'github-app', appId: '1', installationId: '2', privateKeyPath: '/tmp/dummy.pem' },
      profiles: { strict: { mainLane: 'a', debateLane: 'b', onFindings: 'block' } },
      repos: { 'owner/repo': { profile: 'strict', trigger: 'poll', authors: ['alice'] } },
    });

    // Attempt 1 fails -> saves checkRunId 555
    const r1 = await reviewIfEligible({
      config,
      repo: 'owner/repo',
      prNumber: 10,
      source: 'poll',
      getAuthEnv: async () => ({ GH_TOKEN: 'tok-1' }),
      log: () => {},
    });
    assert.equal(r1.outcome, 'failed');
    assert.equal(readResult(stateDir, 'owner/repo', 10, 'sha-cr').checkRunId, 555);

    // Attempt 2 succeeds -> PATCHes check-run 555 (never creates a second check run)
    fs.writeFileSync(exitFile, '0');
    const r2 = await reviewIfEligible({
      config,
      repo: 'owner/repo',
      prNumber: 10,
      source: 'poll',
      getAuthEnv: async () => ({ GH_TOKEN: 'tok-2' }),
      log: () => {},
    });
    assert.deepEqual(r2, { outcome: 'done', counts: { p0: 0, p1: 0, p2: 0 } });

    const calls = fs.readFileSync(ghCallsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const postCount = calls.filter((a) => a.includes('POST') && a.includes('repos/owner/repo/check-runs')).length;
    const patchCalls = calls.filter((a) => a.includes('PATCH') && a.includes('repos/owner/repo/check-runs/555'));
    assert.equal(postCount, 1);
    assert.equal(patchCalls.length, 2);
  } finally {
    process.env.PATH = origPath;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
