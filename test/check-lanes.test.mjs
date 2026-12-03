import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildSkillCheckArgs,
  parseArgs,
  resolveChecks,
  runLaneCheck,
} from '../bootstrap/check-lanes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const OLD_WARNING = 'warning: main and debate are both opencode; the debate is worth more with two different implementers';
const NEW_WARNING = 'warning: main and debate are both opencode/big-pickle; the debate is worth more with two different reviewers';

test('buildSkillCheckArgs forwards lanes and optional timeout to the skill', () => {
  assert.deepEqual(buildSkillCheckArgs({ mainLane: 'a', debateLane: 'b' }), [
    '--check', '--main-lane', 'a', '--debate-lane', 'b',
  ]);
  assert.deepEqual(buildSkillCheckArgs({ mainLane: 'a', debateLane: 'b', timeout: '5m' }), [
    '--check', '--main-lane', 'a', '--debate-lane', 'b', '--timeout', '5m',
  ]);
});

test('resolveChecks reads profiles, their env, and an explicit pair without owning identity', () => {
  const config = {
    profiles: {
      default: { mainLane: 'main-a', debateLane: 'debate-a', env: { LANE_TOKEN: 'value' } },
      strict: { mainLane: 'main-b', debateLane: 'debate-b' },
    },
  };
  assert.deepEqual(resolveChecks({ config, profileName: 'default' }), [{
    name: 'default', mainLane: 'main-a', debateLane: 'debate-a', env: { LANE_TOKEN: 'value' },
  }]);
  assert.deepEqual(resolveChecks({ config, mainLane: 'x', debateLane: 'y' }), [{
    name: '(explicit)', mainLane: 'x', debateLane: 'y', env: {},
  }]);
  const all = resolveChecks({ config });
  assert.equal(all.length, 2);
  assert.deepEqual(all[0].env, { LANE_TOKEN: 'value' });
  assert.deepEqual(all[1].env, {});
  assert.throws(() => resolveChecks({ config: null }), /no config found/i);
  assert.throws(() => resolveChecks({ config, profileName: 'missing' }), /unknown profile/i);
});

test('parseArgs accepts config, profile, explicit lanes, and timeout', () => {
  const opts = parseArgs([
    '--config', '/tmp/factory.json',
    '--profile', 'default',
    '--timeout', '5m',
  ]);
  assert.equal(opts.configPath, '/tmp/factory.json');
  assert.equal(opts.profile, 'default');
  assert.equal(opts.timeout, '5m');

  const explicit = parseArgs(['--main-lane', 'main-a', '--debate-lane', 'debate-a']);
  assert.equal(explicit.mainLane, 'main-a');
  assert.equal(explicit.debateLane, 'debate-a');

  assert.throws(() => parseArgs(['--main-lane', 'only']), /must be provided together/i);
  assert.throws(
    () => parseArgs(['--profile', 'default', '--main-lane', 'a', '--debate-lane', 'b']),
    /cannot be combined/i
  );
});

test('runLaneCheck streams the skill output unchanged, including its warning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-check-lanes-'));
  const script = path.join(dir, 'fake-review.mjs');
  fs.writeFileSync(
    script,
    `process.stdout.write(${JSON.stringify(`header\n${OLD_WARNING}\n${NEW_WARNING}\nchecked-ok\n`)});
process.stderr.write(${JSON.stringify(`check-stderr\n${NEW_WARNING}\n`)});
process.exit(0);
`
  );

  try {
    let stdout = '';
    let stderr = '';
    const result = runLaneCheck({
      script,
      mainLane: 'a',
      debateLane: 'b',
      stream: false,
      write: (chunk) => { stdout += chunk; },
      writeError: (chunk) => { stderr += chunk; },
    });
    assert.equal(result.status, 0);
    assert.match(stdout, /two different implementers/);
    assert.match(stdout, /two different reviewers/);
    assert.match(stdout, /checked-ok/);
    assert.match(stderr, /two different reviewers/);
    assert.match(stderr, /check-stderr/);

    const failing = path.join(dir, 'failing-review.mjs');
    fs.writeFileSync(failing, 'process.exit(1);\n');
    const failed = runLaneCheck({
      script: failing,
      mainLane: 'a',
      debateLane: 'b',
      stream: false,
      write: () => {},
      writeError: () => {},
    });
    assert.equal(failed.status, 1);

    const missing = runLaneCheck({
      script: null,
      mainLane: 'a',
      debateLane: 'b',
      stream: false,
      write: () => {},
      writeError: () => {},
    });
    assert.equal(missing.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runLaneCheck defaults to inheriting the terminal so checks stream live', () => {
  const calls = [];
  const result = runLaneCheck({
    script: '/tmp/fake-review.mjs',
    mainLane: 'a',
    debateLane: 'b',
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0, signal: null };
    },
  });

  assert.equal(result.status, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, process.execPath);
  assert.deepEqual(calls[0].args.slice(1), ['--check', '--main-lane', 'a', '--debate-lane', 'b']);
  assert.equal(calls[0].options.stdio, 'inherit');
});

test('CLI forwards a profile env to the skill check', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-check-env-'));
  const script = path.join(dir, 'fake-review.mjs');
  const envOut = path.join(dir, 'env.txt');
  const configPath = path.join(dir, 'factory.config.json');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';\nfs.writeFileSync(process.env.ENV_OUT, process.env.CUSTOM_CHECK_ENV || 'missing');\nprocess.stdout.write('main ok\\n');\n`
  );
  fs.writeFileSync(configPath, JSON.stringify({
    schemaVersion: 1,
    defaults: {
      reviewScript: script,
      stateDir: path.join(dir, 'state'),
      maxChangedFiles: 100,
      dailyLimit: 3,
      debounceSec: 0,
      maxAttempts: 3,
      stageTimeoutSec: 60,
      reviewTimeoutSec: 60,
      onTooLarge: 'warn',
      commentOnTooLarge: true,
    },
    profiles: {
      p: {
        mainLane: 'main-a',
        debateLane: 'debate-a',
        onFindings: 'comment',
        env: { CUSTOM_CHECK_ENV: 'profile-value' },
      },
    },
    repos: {},
  }));

  try {
    const res = spawnSync(
      process.execPath,
      [path.join(ROOT, 'bootstrap/check-lanes.mjs'), '--config', configPath, '--profile', 'p'],
      { encoding: 'utf8', env: { ...process.env, ENV_OUT: envOut } }
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(envOut, 'utf8'), 'profile-value');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
