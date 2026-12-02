import assert from 'node:assert/strict';
import test from 'node:test';
import { validateConfig } from '../core/config.mjs';
import { runPoll } from '../poller/poll.mjs';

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
