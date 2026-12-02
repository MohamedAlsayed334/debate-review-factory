import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decideStatus, postTooLargeComment, setStatus, summarizeReview } from '../core/status.mjs';

test('summarizeReview parses final findings, empty review, and marker fallback', () => {
  assert.deepEqual(
    summarizeReview({
      stages: {
        final: {
          doc: {
            findings: [
              { id: 'F1', status: 'agreed', severity: 'blocking', axis: 'security' },
              { id: 'F2', status: 'contested', severity: 'blocking', axis: 'correctness' },
              { id: 'F3', status: 'agreed', severity: 'non-blocking', axis: 'tests' },
              { id: 'F4', status: 'withdrawn', severity: 'blocking', axis: 'security' },
            ],
          },
        },
      },
    }),
    { p0: 1, p1: 1, p2: 1 }
  );

  assert.deepEqual(
    summarizeReview({
      stages: { main: { doc: { findings: [] } }, debate: { doc: { new_findings: [] } } },
    }),
    { p0: 0, p1: 0, p2: 0 }
  );

  assert.deepEqual(
    summarizeReview({
      posted: { body: '<!-- debate-review head=abc p0=0 p1=2 p2=1 -->\n...' },
    }),
    { p0: 0, p1: 2, p2: 1 }
  );

  assert.throws(() => summarizeReview({}), /does not contain/);
});

test('decideStatus covers comment, block, too-large warn/block, gh vs github-app, failed, superseded', () => {
  assert.equal(decideStatus({ outcome: 'superseded' }), null);
  assert.equal(decideStatus({ outcome: 'pending' }).state, 'pending');
  assert.equal(decideStatus({ outcome: 'failed' }).state, 'error');

  assert.equal(
    decideStatus({ outcome: 'done', counts: { p0: 0, p1: 0, p2: 2 }, onFindings: 'block' }).state,
    'success'
  );
  assert.equal(
    decideStatus({ outcome: 'done', counts: { p0: 1, p1: 0, p2: 0 }, onFindings: 'block' }).state,
    'failure'
  );
  assert.equal(
    decideStatus({ outcome: 'done', counts: { p0: 1, p1: 0, p2: 0 }, onFindings: 'comment' }).state,
    'success'
  );

  const ghTooLargeWarn = decideStatus({
    outcome: 'too-large',
    onFindings: 'block',
    onTooLarge: 'warn',
    identityMode: 'gh',
    changedFiles: 220,
  });
  assert.equal(ghTooLargeWarn.state, 'success');
  assert.match(ghTooLargeWarn.description, /220 files/);

  const appTooLargeWarn = decideStatus({
    outcome: 'too-large',
    onFindings: 'block',
    onTooLarge: 'warn',
    identityMode: 'github-app',
    changedFiles: 220,
  });
  assert.equal(appTooLargeWarn.checkRun.conclusion, 'neutral');

  const tooLargeBlock = decideStatus({
    outcome: 'too-large',
    onFindings: 'block',
    onTooLarge: 'block',
    identityMode: 'gh',
    changedFiles: 220,
  });
  assert.equal(tooLargeBlock.state, 'failure');
});

test('setStatus and postTooLargeComment invoke gh with expected args and dedupe comments', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-status-'));
  const logFile = path.join(dir, 'gh.log');
  const commentsFile = path.join(dir, 'comments.txt');
  fs.writeFileSync(commentsFile, '');

  const fakeGh = path.join(dir, 'gh');
  fs.writeFileSync(
    fakeGh,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'api' && args[1]?.includes('/comments')) {
  process.stdout.write(fs.readFileSync(${JSON.stringify(commentsFile)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'comment') {
  const bodyIdx = args.indexOf('--body');
  if (bodyIdx !== -1) fs.appendFileSync(${JSON.stringify(commentsFile)}, args[bodyIdx + 1] + '\\n');
}
`,
    { mode: 0o755 }
  );

  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };

  try {
    await setStatus({
      repo: 'o/r',
      sha: 'abc1234',
      decision: decideStatus({ outcome: 'done', counts: { p0: 0, p1: 1, p2: 0 }, onFindings: 'block' }),
      identityMode: 'gh',
      env,
    });
    await setStatus({
      repo: 'o/r',
      sha: 'abc1234',
      decision: decideStatus({ outcome: 'too-large', onFindings: 'block', onTooLarge: 'warn', identityMode: 'github-app', changedFiles: 200 }),
      identityMode: 'github-app',
      env,
    });

    await postTooLargeComment({ repo: 'o/r', prNumber: 5, sha: 'abc1234', changedFiles: 200, maxChangedFiles: 150, env });
    await postTooLargeComment({ repo: 'o/r', prNumber: 5, sha: 'abc1234', changedFiles: 200, maxChangedFiles: 150, env });

    const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(calls.some((a) => a.includes('repos/o/r/statuses/abc1234') && a.includes('state=failure')));
    assert.ok(calls.some((a) => a.includes('repos/o/r/check-runs') && a.includes('conclusion=neutral')));
    const commentCalls = calls.filter((a) => a[0] === 'pr' && a[1] === 'comment');
    assert.equal(commentCalls.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
