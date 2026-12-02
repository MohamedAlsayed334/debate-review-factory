import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseArgs, resolveCiTarget, runCi } from '../ci/ci-run.mjs';
import { validateConfig } from '../core/config.mjs';

test('parseArgs and resolveCiTarget handle flags, env vars, GITHUB_REPOSITORY, and bad inputs', () => {
  assert.deepEqual(
    parseArgs(['--repo', 'a/b', '--pr', '12', '--dry-run', '--config', '/tmp/c.json']),
    { dryRun: true, repo: 'a/b', pr: '12', configPath: '/tmp/c.json' }
  );
  assert.throws(() => parseArgs(['--bogus']), /unknown option/);
  assert.throws(() => parseArgs(['--repo']), /missing value/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-ci-'));
  const eventPath = path.join(dir, 'event.json');
  const badEventPath = path.join(dir, 'bad-event.json');
  fs.writeFileSync(eventPath, JSON.stringify({ repository: { full_name: 'alice/app' }, pull_request: { number: 17 } }));
  fs.writeFileSync(badEventPath, '{broken');

  try {
    assert.deepEqual(
      resolveCiTarget({ repo: null, pr: null }, { GITHUB_EVENT_PATH: eventPath }),
      { repo: 'alice/app', prNumber: 17 }
    );
    assert.deepEqual(
      resolveCiTarget({ repo: null, pr: null }, { GITHUB_REPOSITORY: 'org/repo', FACTORY_PR: '5' }),
      { repo: 'org/repo', prNumber: 5 }
    );
    assert.throws(() => resolveCiTarget({ repo: null, pr: null }, { GITHUB_EVENT_PATH: badEventPath }), /Invalid JSON/);
    assert.throws(() => resolveCiTarget({ repo: '../bad', pr: '9' }, {}), /Invalid or missing repository/);
    assert.throws(() => resolveCiTarget({ repo: 'bob/api', pr: 'abc' }, {}), /Invalid or missing PR number/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runCi forwards getAuthEnv and source=ci and maps outcomes and auth errors', async () => {
  const config = validateConfig({
    schemaVersion: 1,
    profiles: { def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' } },
    repos: { 'alice/app': { profile: 'def', trigger: 'ci', authors: ['alice'] } },
  });

  let seenCall = null;
  const okRun = await runCi({
    config,
    repo: 'alice/app',
    prNumber: 17,
    getAuthEnv: async () => ({ GH_TOKEN: 'app-tok' }),
    review: async (args) => {
      seenCall = args;
      assert.equal((await args.getAuthEnv()).GH_TOKEN, 'app-tok');
      return { outcome: 'done', counts: { p0: 0, p1: 0, p2: 0 } };
    },
    log: () => {},
  });
  assert.equal(okRun.exitCode, 0);
  assert.equal(seenCall.source, 'ci');

  const failRun = await runCi({
    config,
    repo: 'alice/app',
    prNumber: 17,
    getAuthEnv: async () => null,
    review: async () => ({ outcome: 'failed', reason: 'exit-1' }),
    log: () => {},
  });
  assert.equal(failRun.exitCode, 1);

  await assert.rejects(
    () => runCi({
      config,
      repo: 'alice/app',
      prNumber: 17,
      getAuthEnv: async () => { throw new Error('bad pem'); },
      review: async ({ getAuthEnv }) => {
        await getAuthEnv();
        return { outcome: 'done' };
      },
      log: () => {},
    }),
    /bad pem/
  );
});
