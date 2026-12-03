import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateConfig } from '../core/config.mjs';
import { reviewIfEligible } from '../core/review.mjs';
import { postHostedReview, runSandboxReview } from '../core/sandbox.mjs';

const samplePR = {
  number: 10,
  url: 'https://github.com/owner/repo/pull/10',
  headRefOid: 'sha-docker',
  baseRefOid: 'base-docker',
  isDraft: false,
  isCrossRepository: false,
  author: { login: 'alice' },
  changedFiles: 5,
  state: 'OPEN',
};

function readJsonLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await delay(25);
  }
  throw new Error('timed out waiting for condition');
}

function setupFakeTools({ dockerBehavior = {}, ghBehavior = {}, runJson = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-sandbox-test-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });

  const files = {
    gitLog: path.join(dir, 'git.log'),
    dockerLog: path.join(dir, 'docker.log'),
    dockerInspect: path.join(dir, 'docker-inspect.json'),
    dockerBehavior: path.join(dir, 'docker-behavior.json'),
    signalLog: path.join(dir, 'signals.log'),
    ghLog: path.join(dir, 'gh.log'),
    ghBehavior: path.join(dir, 'gh-behavior.json'),
    ghPosts: path.join(dir, 'gh-posts.log'),
    prFile: path.join(dir, 'pr.json'),
    runJson: path.join(dir, 'run.json'),
  };

  fs.writeFileSync(files.dockerBehavior, JSON.stringify(dockerBehavior));
  fs.writeFileSync(files.ghBehavior, JSON.stringify(ghBehavior));
  fs.writeFileSync(files.prFile, JSON.stringify(samplePR));
  if (runJson) fs.writeFileSync(files.runJson, JSON.stringify(runJson));

  fs.writeFileSync(
    path.join(binDir, 'git'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(files.gitLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'clone') {
  const dir = args[args.length - 1];
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{}');
  fs.writeFileSync(path.join(dir, '.mcp.json'), '{}');
  fs.writeFileSync(path.join(dir, 'src.js'), 'export default 1;\\n');
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  fs.writeFileSync(
    path.join(binDir, 'docker'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(files.dockerLog)}, JSON.stringify({ args, env: process.env }) + '\\n');
if (args[0] === 'rm') process.exit(0);
if (args[0] !== 'run') process.exit(0);

const mounts = {};
const envFlags = {};
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '-v') {
    const parts = args[++i].split(':');
    mounts[parts[1]] = parts[0];
  } else if (args[i] === '-e') {
    const spec = args[++i];
    const eq = spec.indexOf('=');
    envFlags[spec.slice(0, eq)] = spec.slice(eq + 1);
  }
}
const work = mounts['/work'];
const out = mounts['/out'];
fs.writeFileSync(${JSON.stringify(files.dockerInspect)}, JSON.stringify({
  args,
  envFlags,
  worktree: work,
  claudePresent: work ? fs.existsSync(path.join(work, '.claude')) : null,
  mcpPresent: work ? fs.existsSync(path.join(work, '.mcp.json')) : null,
}));
if (out) {
  fs.mkdirSync(out, { recursive: true });
  if (fs.existsSync(${JSON.stringify(files.runJson)})) {
    fs.copyFileSync(${JSON.stringify(files.runJson)}, path.join(out, 'run.json'));
  }
}

(async () => {
  const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(files.dockerBehavior)}, 'utf8'));
  if (behavior.sleepMs) {
    const onSignal = (signal) => {
      fs.appendFileSync(${JSON.stringify(files.signalLog)}, signal + '\\n');
      process.exit(0);
    };
    process.on('SIGTERM', () => onSignal('SIGTERM'));
    process.on('SIGINT', () => onSignal('SIGINT'));
    await new Promise((resolve) => setTimeout(resolve, behavior.sleepMs));
  }
  process.exit(behavior.exitCode ?? 0);
})();
`,
    { mode: 0o755 }
  );

  fs.writeFileSync(
    path.join(binDir, 'gh'),
    `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(files.ghLog)}, JSON.stringify(args) + '\\n');
const behavior = JSON.parse(fs.readFileSync(${JSON.stringify(files.ghBehavior)}, 'utf8'));
if (args[0] === 'pr' && args[1] === 'view') {
  process.stdout.write(fs.readFileSync(${JSON.stringify(files.prFile)}, 'utf8'));
  process.exit(0);
}
if (args[0] === 'api' && args.includes('--paginate') && args.some((arg) => arg.includes('/reviews'))) {
  process.stdout.write(behavior.reviewBodies || '');
  process.exit(0);
}
if (args[0] === 'api' && args.includes('POST') && args.some((arg) => arg.includes('/reviews'))) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => {
    fs.appendFileSync(${JSON.stringify(files.ghPosts)}, input + '\\n');
    if (behavior.failPost) {
      process.stderr.write('review post failed');
      process.exit(1);
    }
    process.stdout.write(JSON.stringify({ id: 42, html_url: 'https://example.test/review/42' }));
    process.exit(0);
  });
  return;
}
process.exit(0);
`,
    { mode: 0o755 }
  );

  return {
    dir,
    binDir,
    ...files,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

test('docker sandbox strips GitHub tokens, mounts /work read-only, removes agent config, and cleans up', async () => {
  const ctx = setupFakeTools();
  const outDir = path.join(ctx.dir, 'out');
  const original = {
    PATH: process.env.PATH,
    GH_TOKEN: process.env.GH_TOKEN,
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    FACTORY_CONFIG: process.env.FACTORY_CONFIG,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    GIT_CONFIG_COUNT: process.env.GIT_CONFIG_COUNT,
    GIT_CONFIG_KEY_0: process.env.GIT_CONFIG_KEY_0,
    GIT_CONFIG_VALUE_0: process.env.GIT_CONFIG_VALUE_0,
  };

  process.env.PATH = `${ctx.binDir}:${original.PATH}`;
  process.env.GH_TOKEN = 'host-gh-secret';
  process.env.GITHUB_TOKEN = 'host-github-secret';
  process.env.FACTORY_CONFIG = '/secret/factory.config.json';
  process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';
  process.env.GIT_CONFIG_COUNT = '1';
  process.env.GIT_CONFIG_KEY_0 = 'credential.helper';
  process.env.GIT_CONFIG_VALUE_0 = '!gh auth git-credential';

  try {
    const run = runSandboxReview({
      repo: 'owner/repo',
      prNumber: 10,
      headSha: 'sha-docker',
      baseSha: 'base-docker',
      mainLane: 'lane-main',
      debateLane: 'lane-debate',
      minConfidence: 0.7,
      contested: 'drop',
      sandbox: {
        mode: 'docker',
        image: 'reviewer:test',
        network: 'none',
        extraMounts: ['/host/cache:/cache:ro'],
      },
      env: { SAFE_VAR: 'ok', GH_TOKEN: 'config-secret' },
      ghEnv: process.env,
      outDir,
      stageTimeoutSec: 60,
      timeoutSec: 30,
      log: () => {},
    });

    const result = await run.promise;
    assert.equal(result.exitCode, 0);

    const dockerCalls = readJsonLines(ctx.dockerLog);
    const runCall = dockerCalls.find((call) => call.args[0] === 'run');
    assert.ok(runCall, 'docker run was invoked');
    const { args, env } = runCall;

    assert.ok(args.includes('--rm'));
    assert.ok(args.includes('--init'));
    assert.ok(args.includes('--cap-drop=ALL'));
    assert.ok(args.includes('--security-opt=no-new-privileges'));
    assert.ok(args.includes('--read-only'));
    assert.ok(args.includes('/tmp:rw,noexec,nosuid'));
    assert.ok(args.includes('reviewer:test'));
    assert.ok(args.includes('--network') && args.includes('none'));
    assert.ok(args.includes('/host/cache:/cache:ro'));
    assert.ok(args.includes('--local'));
    assert.ok(args.includes('--repo-dir') && args.includes('/work'));
    assert.ok(args.includes('--base') && args.includes('base-docker'));
    assert.ok(args.includes('--main-lane') && args.includes('lane-main'));
    assert.ok(args.includes('--debate-lane') && args.includes('lane-debate'));
    assert.ok(args.includes('--out-dir') && args.includes('/out'));
    assert.ok(args.includes('--timeout') && args.includes('60s'));
    assert.ok(args.includes('--contested') && args.includes('drop'));
    assert.ok(args.includes('--min-confidence') && args.includes('0.7'));
    assert.ok(args.some((arg) => arg.endsWith(':/work:ro')));
    assert.ok(args.some((arg) => arg.endsWith(':/out:rw')));

    // The docker CLI process and the container flags both stay free of GitHub credentials.
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'FACTORY_CONFIG', 'SSH_AUTH_SOCK', 'GIT_CONFIG_COUNT']) {
      assert.equal(env[key], undefined, `${key} must not reach the docker process`);
    }

    const inspect = JSON.parse(fs.readFileSync(ctx.dockerInspect, 'utf8'));
    for (const key of ['GH_TOKEN', 'GITHUB_TOKEN', 'FACTORY_CONFIG', 'SSH_AUTH_SOCK', 'GIT_CONFIG_COUNT']) {
      assert.equal(inspect.envFlags[key], undefined, `${key} must not be passed with -e`);
    }
    assert.equal(inspect.envFlags.SAFE_VAR, 'ok');
    assert.equal(inspect.claudePresent, false, '.claude was stripped before mounting');
    assert.equal(inspect.mcpPresent, false, '.mcp.json was stripped before mounting');

    assert.equal(fs.existsSync(inspect.worktree), false, 'disposable worktree was removed');
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    ctx.cleanup();
  }
});

test('postHostedReview posts one COMMENT review, skips duplicates, and dry-run prints without posting', async () => {
  const ctx = setupFakeTools();
  const originalPath = process.env.PATH;
  process.env.PATH = `${ctx.binDir}:${originalPath}`;

  const runJson = {
    pr: { head: 'abc1234' },
    posted: {
      body: '<!-- debate-review head=abc1234 main=a debate=b -->\nReview body',
      comments: [
        { path: 'src/a.js', line: 5, start_line: 2, body: 'Fix this', claim: 'a claim' },
        { path: 'src/b.js', line: 9, body: 'Consider this' },
      ],
    },
  };

  try {
    const first = await postHostedReview({
      repo: 'owner/repo',
      prNumber: 10,
      runJson,
      ghEnv: process.env,
    });
    assert.equal(first.outcome, 'posted');
    assert.equal(first.reviewId, 42);

    const posts = readJsonLines(ctx.ghPosts);
    assert.equal(posts.length, 1);
    const payload = posts[0];
    assert.equal(payload.commit_id, 'abc1234');
    assert.equal(payload.event, 'COMMENT');
    assert.equal(payload.body, runJson.posted.body);
    assert.equal(payload.comments.length, 2);
    assert.deepEqual(payload.comments[0], {
      path: 'src/a.js',
      line: 5,
      side: 'RIGHT',
      body: 'Fix this',
      start_line: 2,
      start_side: 'RIGHT',
    });
    assert.equal(payload.comments[0].claim, undefined);
    assert.deepEqual(payload.comments[1], {
      path: 'src/b.js',
      line: 9,
      side: 'RIGHT',
      body: 'Consider this',
    });

    const ghCalls = readJsonLines(ctx.ghLog);
    assert.ok(ghCalls.some((args) => (
      args[0] === 'api'
      && args.includes('POST')
      && args.includes('repos/owner/repo/pulls/10/reviews')
    )));

    // A review carrying the head marker means the poster must not duplicate it.
    fs.writeFileSync(ctx.ghBehavior, JSON.stringify({
      reviewBodies: '<!-- debate-review head=abc1234 main=a debate=b -->',
    }));
    const second = await postHostedReview({
      repo: 'owner/repo',
      prNumber: 10,
      runJson,
      ghEnv: process.env,
    });
    assert.equal(second.outcome, 'already-reviewed');
    assert.equal(readJsonLines(ctx.ghPosts).length, 1, 'no duplicate review was posted');

    const callsBeforeDryRun = readJsonLines(ctx.ghLog).length;
    let printed = '';
    const dry = await postHostedReview({
      repo: 'owner/repo',
      prNumber: 10,
      runJson,
      ghEnv: process.env,
      dryRun: true,
      write: (chunk) => { printed += chunk; },
    });
    assert.equal(dry.outcome, 'dry-run');
    assert.match(printed, /REVIEW BODY/);
    assert.match(printed, /src\/a\.js:2-5/);
    assert.match(printed, /Fix this/);
    assert.match(printed, /nothing posted/);
    assert.equal(readJsonLines(ctx.ghLog).length, callsBeforeDryRun, 'dry-run made no GitHub calls');
    assert.equal(readJsonLines(ctx.ghPosts).length, 1);
  } finally {
    process.env.PATH = originalPath;
    ctx.cleanup();
  }
});

test('reviewIfEligible in docker mode posts the sandboxed run.json and does not need a host reviewScript', async () => {
  const head = 'sha-docker-integration';
  const runJson = {
    pr: { head },
    stages: {
      final: {
        doc: {
          findings: [
            { id: 'F1', status: 'agreed', severity: 'non-blocking', axis: 'tests' },
          ],
        },
      },
    },
    posted: {
      body: `<!-- debate-review head=${head} main=a debate=b -->\nSandboxed review`,
      comments: [{ path: 'src.js', line: 1, body: 'Small nit' }],
    },
  };
  const ctx = setupFakeTools({ runJson });
  fs.writeFileSync(ctx.prFile, JSON.stringify({
    ...samplePR,
    headRefOid: head,
    baseRefOid: 'base-integration',
  }));

  const originalPath = process.env.PATH;
  process.env.PATH = `${ctx.binDir}:${originalPath}`;

  try {
    const config = validateConfig({
      schemaVersion: 1,
      defaults: {
        reviewScript: path.join(ctx.dir, 'missing-host-review-pr.mjs'),
        stateDir: path.join(ctx.dir, 'state'),
        debounceSec: 0,
        dailyLimit: 5,
        maxAttempts: 3,
        stageTimeoutSec: 60,
        reviewTimeoutSec: 60,
        sandbox: { mode: 'docker', image: 'reviewer:test' },
      },
      profiles: {
        strict: { mainLane: 'lane-a', debateLane: 'lane-b', onFindings: 'block' },
      },
      repos: {
        'owner/repo': { profile: 'strict', trigger: 'poll', authors: ['alice'] },
      },
    });

    const result = await reviewIfEligible({
      config,
      repo: 'owner/repo',
      prNumber: 10,
      source: 'poll',
      watchIntervalMs: 0,
      log: () => {},
    });
    assert.deepEqual(result, { outcome: 'done', counts: { p0: 0, p1: 0, p2: 1 } });

    const posts = readJsonLines(ctx.ghPosts);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].commit_id, head);
    assert.equal(posts[0].event, 'COMMENT');

    const ghCalls = readJsonLines(ctx.ghLog);
    assert.ok(ghCalls.some((args) => (
      args[0] === 'api'
      && args.includes('POST')
      && args.includes('repos/owner/repo/pulls/10/reviews')
    )));
    assert.ok(ghCalls.some((args) => args.some((arg) => arg.includes(`/statuses/${head}`))));
    assert.ok(ghCalls.some((args) => args.some((arg) => arg.includes(`/statuses/${head}`)) && args.includes('state=success')));

    const dockerRun = readJsonLines(ctx.dockerLog).find((call) => call.args[0] === 'run');
    assert.ok(dockerRun, 'the review ran through docker');
    assert.equal(dockerRun.env.GH_TOKEN, undefined);
    assert.equal(dockerRun.env.GITHUB_TOKEN, undefined);
  } finally {
    process.env.PATH = originalPath;
    ctx.cleanup();
  }
});

test('cancel terminates the container via docker rm -f and SIGTERM', async () => {
  const ctx = setupFakeTools({ dockerBehavior: { sleepMs: 10_000 } });
  const outDir = path.join(ctx.dir, 'out');
  const originalPath = process.env.PATH;
  process.env.PATH = `${ctx.binDir}:${originalPath}`;

  try {
    const run = runSandboxReview({
      repo: 'owner/repo',
      prNumber: 10,
      headSha: 'sha-cancel',
      baseSha: 'base-cancel',
      mainLane: 'lane-main',
      debateLane: 'lane-debate',
      sandbox: { mode: 'docker', image: 'reviewer:test' },
      env: {},
      ghEnv: process.env,
      outDir,
      stageTimeoutSec: 60,
      timeoutSec: 30,
      log: () => {},
    });

    await waitFor(() => (
      fs.existsSync(ctx.dockerLog)
      && readJsonLines(ctx.dockerLog).some((call) => call.args[0] === 'run')
    ));

    run.cancel();
    const result = await Promise.race([
      run.promise,
      delay(5000).then(() => { throw new Error('cancel did not finish the run'); }),
    ]);

    assert.notEqual(result.exitCode, 0);
    await delay(150);

    const dockerCalls = readJsonLines(ctx.dockerLog);
    assert.ok(
      dockerCalls.some((call) => (
        call.args[0] === 'rm'
        && call.args[1] === '-f'
        && call.args[2] === run.containerName
      )),
      'docker rm -f was used for the named container'
    );
    assert.ok(
      fs.existsSync(ctx.signalLog)
      || result.signal === 'SIGTERM',
      'the container process received SIGTERM'
    );

    const inspect = JSON.parse(fs.readFileSync(ctx.dockerInspect, 'utf8'));
    assert.equal(fs.existsSync(inspect.worktree), false, 'worktree cleanup runs after cancellation');
  } finally {
    process.env.PATH = originalPath;
    ctx.cleanup();
  }
});
