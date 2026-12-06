import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../core/config.mjs';
import { parseArgs, runPoll, runWatch, sleepAbortable } from '../poller/poll.mjs';
import { parseBgArgs, startBackgroundWatch, statusBackgroundWatch, stopBackgroundWatch } from '../poller/poll-watch-bg.mjs';

test('runPoll skips ci-only repos, forwards getAuthEnv, tolerates list errors, and honors shutdown flag', async () => {
  const config = validateConfig({
    schemaVersion: 1,
    profiles: { def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' } },
    repos: {
      'o/ci-only': { profile: 'def', trigger: 'ci', authors: ['me'] },
      'o/failing': { profile: 'def', trigger: 'poll', authors: ['me'] },
      'o/ok': { profile: 'def', trigger: 'both', authors: ['me'] },
    },
  });

  const reviewed = [];
  const errors = [];
  let shutDown = false;

  const summary = await runPoll({
    config,
    getAuthEnv: async () => ({ GH_TOKEN: 'tok-poll' }),
    listPRs: async (repo, authEnv) => {
      assert.equal(authEnv.GH_TOKEN, 'tok-poll');
      if (repo === 'o/failing') throw new Error('network down');
      return [1, 2, 3];
    },
    review: async ({ repo, prNumber, getAuthEnv }) => {
      assert.equal((await getAuthEnv()).GH_TOKEN, 'tok-poll');
      reviewed.push(`${repo}#${prNumber}`);
      if (prNumber === 2) shutDown = true;
      return { outcome: 'done' };
    },
    errorLog: (msg) => errors.push(msg),
    isShuttingDown: () => shutDown,
  });

  assert.deepEqual(reviewed, ['o/ok#1', 'o/ok#2']);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /o\/failing/);
  assert.deepEqual(summary, { pollRepos: 2, authFailures: 0 });
});

test('runPoll counts auth failures across all poll repos', async () => {
  const config = validateConfig({
    schemaVersion: 1,
    profiles: { def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' } },
    repos: {
      'o/a': { profile: 'def', trigger: 'poll', authors: ['me'] },
      'o/b': { profile: 'def', trigger: 'both', authors: ['me'] },
    },
  });

  const errors = [];
  const summary = await runPoll({
    config,
    getAuthEnv: async () => { throw new Error('app auth failed'); },
    errorLog: (msg) => errors.push(msg),
  });

  assert.deepEqual(summary, { pollRepos: 2, authFailures: 2 });
  assert.equal(errors.length, 2);
});

test('parseArgs validates --watch, --interval, and --help cleanly', () => {
  assert.deepEqual(parseArgs([], {}), {
    dryRun: false,
    watch: false,
    intervalSec: 180,
    help: false,
    configPath: parseArgs([], {}).configPath,
  });

  const w = parseArgs(['--watch', '--interval', '60', '--dry-run'], {});
  assert.equal(w.watch, true);
  assert.equal(w.intervalSec, 60);
  assert.equal(w.dryRun, true);

  assert.equal(parseArgs(['--help'], {}).help, true);
  assert.throws(() => parseArgs(['--interval', '60'], {}), /--interval requires --watch/);
  assert.throws(() => parseArgs(['--watch', '--interval', '5'], {}), /between 10 and 86400/);
  assert.throws(() => parseArgs(['--watch', '--interval', 'abc'], {}), /between 10 and 86400/);
  assert.throws(() => parseArgs(['--bogus'], {}), /unknown option/);
});

test('runWatch runs sequentially, survives transient cycle errors, and sleepAbortable exits early on abort', async () => {
  const config = validateConfig({
    schemaVersion: 1,
    profiles: { def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' } },
    repos: { 'o/a': { profile: 'def', trigger: 'poll', authors: ['me'] } },
  });

  const logs = [];
  const errors = [];
  const sleeps = [];
  let shuttingDown = false;
  let calls = 0;

  const res = await runWatch({
    config,
    intervalSec: 45,
    getAuthEnv: async () => ({ GH_TOKEN: 'tok' }),
    poll: async () => {
      calls += 1;
      if (calls === 1) throw new Error('temporary gh outage');
      if (calls === 2) return { pollRepos: 1, authFailures: 0 };
      shuttingDown = true;
      return { pollRepos: 1, authFailures: 0 };
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    isShuttingDown: () => shuttingDown,
    log: (m) => logs.push(m),
    errorLog: (m) => errors.push(m),
  });

  assert.equal(res.cycles, 3);
  assert.deepEqual(sleeps, [45_000, 45_000]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /temporary gh outage/);
  assert.equal(logs.length, 3);
  assert.match(logs[1], /poll cycle #2 finished/);
  assert.match(logs[2], /shutting down/);

  const ac = new AbortController();
  const start = Date.now();
  setTimeout(() => ac.abort(), 15);
  await sleepAbortable(10_000, ac.signal);
  assert.ok(Date.now() - start < 1000);
});

test('poll-watch-bg starts, reports status, prevents duplicates, and stops cleanly', async () => {
  const opts = parseBgArgs(['start', '--interval', '60', '--dry-run']);
  assert.equal(opts.action, 'start');
  assert.deepEqual(opts.forwardArgs, ['--interval', '60', '--dry-run']);
  assert.throws(() => parseBgArgs(['bogus']), /unknown command/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-bg-'));
  const pidFile = path.join(tmpDir, 'poll-watch.pid');
  const logFile = path.join(tmpDir, 'poller.log');
  const fakePoller = path.join(tmpDir, 'fake-poll.mjs');
  fs.writeFileSync(fakePoller, 'setInterval(() => {}, 1000);\n');

  try {
    const started = startBackgroundWatch({ pidFile, logFile, pollScript: fakePoller });
    assert.equal(started.status, 'started');
    assert.ok(Number.isInteger(started.pid) && started.pid > 0);

    const st = statusBackgroundWatch({ pidFile });
    assert.equal(st.running, true);
    assert.equal(st.pid, started.pid);

    const dup = startBackgroundWatch({ pidFile, logFile, pollScript: fakePoller });
    assert.equal(dup.status, 'already-running');
    assert.equal(dup.pid, started.pid);

    const stopped = await stopBackgroundWatch({ pidFile, waitMs: 2000 });
    assert.equal(stopped.status, 'stopped');
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
