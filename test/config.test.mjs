import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isValidRepoName, loadConfig, resolveRepo, validateConfig } from '../core/config.mjs';

function makeValidConfig() {
  return {
    schemaVersion: 1,
    defaults: {
      reviewScript: '/opt/skills/debate-review/scripts/review-pr.mjs',
      stateDir: '/var/lib/debate-review/state',
      maxChangedFiles: 150,
      dailyLimit: 10,
      debounceSec: 120,
      maxAttempts: 3,
      stageTimeoutSec: 1800,
      reviewTimeoutSec: 5400,
      onTooLarge: 'warn',
      commentOnTooLarge: true,
    },
    identity: { mode: 'gh' },
    profiles: {
      'opencode-pair': {
        mainLane: 'oc-model-a',
        debateLane: 'oc-model-b',
        env: { OPENCODE_CONFIG_DIR: '/home/bot/.opencode-b' },
        onFindings: 'block',
        onTooLarge: 'block',
        minConfidence: 0.7,
        contested: 'drop',
      },
    },
    repos: {
      'Alice/My-Repo': {
        profile: 'opencode-pair',
        trigger: 'both',
        authors: ['Alice', 'vps-bot'],
        maxChangedFiles: 80,
      },
    },
  };
}

test('valid config loads and resolves repo case-insensitively with overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-cfg-'));
  const file = path.join(dir, 'factory.config.json');
  fs.writeFileSync(file, JSON.stringify(makeValidConfig()));

  const cfg = loadConfig(file);
  const resolved = resolveRepo(cfg, 'alice/my-repo');
  assert.ok(resolved);
  assert.equal(resolved.repo, 'Alice/My-Repo');
  assert.equal(resolved.limits.maxChangedFiles, 80);
  assert.equal(resolved.limits.stageTimeoutSec, 1800);
  assert.equal(resolved.limits.reviewTimeoutSec, 5400);
  assert.equal(resolved.onTooLarge, 'block');
  assert.equal(resolved.minConfidence, 0.7);
  assert.equal(resolved.contested, 'drop');
  assert.equal(resolved.profile.mainLane, 'oc-model-a');
  assert.equal(resolved.profile.debateLane, 'oc-model-b');
  assert.equal(resolveRepo(cfg, 'Alice/Other'), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('minConfidence and contested stay undefined unless explicitly configured', () => {
  const raw = {
    schemaVersion: 1,
    profiles: {
      def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' },
    },
    repos: {
      'owner/repo': { profile: 'def', trigger: 'poll', authors: ['owner'] },
    },
  };
  const cfg = validateConfig(raw);
  const resolved = resolveRepo(cfg, 'owner/repo');
  assert.equal(resolved.minConfidence, undefined);
  assert.equal(resolved.contested, undefined);
  assert.equal('showSameImplementerWarning' in cfg.defaults, false);
});

test('config resolves default stateDir cleanly for both config/ and root-level files', () => {
  const raw = {
    schemaVersion: 1,
    profiles: {
      def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' },
    },
    repos: {
      'owner/repo': { profile: 'def', trigger: 'poll', authors: ['owner'] },
    },
  };
  const cfgInConfigDir = validateConfig(raw, '/tmp/factory/config/factory.config.json');
  assert.equal(cfgInConfigDir.defaults.stateDir, '/tmp/factory/state');

  const cfgAtRoot = validateConfig(raw, '/tmp/factory/factory.config.json');
  assert.equal(cfgAtRoot.defaults.stateDir, '/tmp/factory/state');
});

test('config validation rejects invalid fields, dot segments, dangerous env, and unsupported identity', () => {
  const badCases = [
    ['schemaVersion', (c) => { c.schemaVersion = 2; }],
    ['defaults.reviewScript', (c) => { c.defaults.reviewScript = 'relative/review-pr.mjs'; }],
    ['defaults.stateDir', (c) => { c.defaults.stateDir = 'relative/state'; }],
    ['defaults.maxChangedFiles', (c) => { c.defaults.maxChangedFiles = 0; }],
    ['defaults.debounceSec', (c) => { c.defaults.debounceSec = 9999; }],
    ['minConfidence must be a number between 0 and 1', (c) => { c.defaults.minConfidence = 1.5; }],
    ['minConfidence must be a number between 0 and 1', (c) => { c.profiles['opencode-pair'].minConfidence = -0.1; }],
    ['contested must be one of', (c) => { c.defaults.contested = 'keep'; }],
    ['reviewTimeoutSec must be >=', (c) => { c.defaults.stageTimeoutSec = 3000; c.defaults.reviewTimeoutSec = 1000; }],
    ['Unknown key', (c) => { c.extraTop = true; }],
    ['Unknown key', (c) => { c.profiles['opencode-pair'].extra = 1; }],
    ['Invalid profile name', (c) => { c.profiles['Bad_Name'] = c.profiles['opencode-pair']; }],
    ['must be different', (c) => { c.profiles['opencode-pair'].debateLane = 'oc-model-a'; }],
    ['blocked', (c) => { c.profiles['opencode-pair'].env.MY_API_KEY = 'abc'; }],
    ['blocked', (c) => { c.profiles['opencode-pair'].env.GH_TOKEN = 'abc'; }],
    ['blocked', (c) => { c.profiles['opencode-pair'].env.NODE_OPTIONS = '--inspect'; }],
    ['blocked', (c) => { c.profiles['opencode-pair'].env.PATH = '/tmp/bin'; }],
    ['blocked', (c) => { c.profiles['opencode-pair'].env.AWS_ACCESS_KEY_ID = 'AKIA'; }],
    ['unknown profile', (c) => { c.repos['Alice/My-Repo'].profile = 'nope'; }],
    ['Invalid repo key', (c) => { c.repos['../evil'] = c.repos['Alice/My-Repo']; }],
    ['Invalid repo key', (c) => { c.repos['owner/..'] = c.repos['Alice/My-Repo']; }],
    ['trigger', (c) => { c.repos['Alice/My-Repo'].trigger = 'webhook'; }],
    ['authors', (c) => { c.repos['Alice/My-Repo'].authors = []; }],
    ['identity.privateKeyPath', (c) => {
      c.identity = { mode: 'github-app', appId: '1', installationId: '2', privateKeyPath: 'rel.pem' };
    }],
    ['identity.appId', (c) => {
      c.identity = { mode: 'github-app', appId: '', installationId: '2', privateKeyPath: '/tmp/a.pem' };
    }],
    ['identity.appId', (c) => {
      c.identity = { mode: 'github-app', appId: '0', installationId: '2', privateKeyPath: '/tmp/a.pem' };
    }],
    ['identity.appId', (c) => {
      c.identity = { mode: 'github-app', appId: ' 12 ', installationId: '2', privateKeyPath: '/tmp/a.pem' };
    }],
    ['identity.installationId', (c) => {
      c.identity = { mode: 'github-app', appId: '1', installationId: 'abc', privateKeyPath: '/tmp/a.pem' };
    }],
  ];

  for (const [expectedText, mutate] of badCases) {
    const cfg = makeValidConfig();
    mutate(cfg);
    assert.throws(
      () => validateConfig(cfg),
      (err) => err instanceof Error && err.message.includes(expectedText),
      `Expected error mentioning "${expectedText}"`
    );
  }
});

test('isValidRepoName rejects whitespace, newlines, dot segments, and extra slashes', () => {
  assert.equal(isValidRepoName('owner/repo'), true);
  assert.equal(isValidRepoName('owner/repo\n'), false);
  assert.equal(isValidRepoName('../bad'), false);
  assert.equal(isValidRepoName('owner/..'), false);
  assert.equal(isValidRepoName('owner/repo/extra'), false);
  assert.equal(isValidRepoName('a b/c'), false);
});

test('config accepts valid github-app identity and normalizes numeric IDs to strings', () => {
  const cfg = makeValidConfig();
  cfg.identity = { mode: 'github-app', appId: 12345, installationId: 67890, privateKeyPath: '/etc/drf/app.pem' };
  const parsed = validateConfig(cfg);
  assert.deepEqual(parsed.identity, {
    mode: 'github-app',
    appId: '12345',
    installationId: '67890',
    privateKeyPath: '/etc/drf/app.pem',
  });
});

test('sandbox defaults to host and docker validates/normalizes image, network, mounts', () => {
  const cfg = makeValidConfig();
  const defaulted = validateConfig(cfg);
  assert.deepEqual(defaulted.defaults.sandbox, { mode: 'host' });
  assert.deepEqual(resolveRepo(defaulted, 'Alice/My-Repo').sandbox, { mode: 'host' });

  cfg.defaults.sandbox = {
    mode: 'docker',
    network: 'none',
    extraMounts: ['/host/cache:/cache:ro', '/host/scratch:/scratch:rw'],
  };
  const dockerCfg = validateConfig(cfg);
  assert.deepEqual(dockerCfg.defaults.sandbox, {
    mode: 'docker',
    image: 'debate-review-sandbox:latest',
    network: 'none',
    extraMounts: ['/host/cache:/cache:ro', '/host/scratch:/scratch:rw'],
  });

  const resolved = resolveRepo(dockerCfg, 'alice/my-repo');
  assert.equal(resolved.sandbox.mode, 'docker');
  assert.equal(resolved.sandbox.image, 'debate-review-sandbox:latest');
  assert.equal(resolved.sandbox.network, 'none');
  // resolveRepo hands out a copy of the mount list, not the mutable config array.
  resolved.sandbox.extraMounts.push('/mutated:/mutated');
  assert.equal(dockerCfg.defaults.sandbox.extraMounts.length, 2);

  cfg.defaults.sandbox = { mode: 'docker', image: 'custom/reviewer:1' };
  assert.deepEqual(validateConfig(cfg).defaults.sandbox, {
    mode: 'docker',
    image: 'custom/reviewer:1',
    extraMounts: [],
  });
});

test('sandbox validation rejects invalid modes, keys, images, networks, and unsafe mounts', () => {
  const badCases = [
    ['defaults.sandbox must be an object', (c) => { c.defaults.sandbox = 'docker'; }],
    ['mode must be one of', (c) => { c.defaults.sandbox = { mode: 'podman' }; }],
    ['Unknown key', (c) => { c.defaults.sandbox = { mode: 'docker', privileged: true }; }],
    ['image must be a non-empty string', (c) => { c.defaults.sandbox = { mode: 'docker', image: '' }; }],
    ['image must be a non-empty string', (c) => { c.defaults.sandbox = { mode: 'docker', image: 42 }; }],
    ['network must be a non-empty string', (c) => { c.defaults.sandbox = { mode: 'docker', network: '' }; }],
    ['network must contain only', (c) => { c.defaults.sandbox = { mode: 'docker', network: 'bad network' }; }],
    ['extraMounts must be an array', (c) => { c.defaults.sandbox = { mode: 'docker', extraMounts: '/a:/b' }; }],
    ['hostPath:containerPath[:ro|rw]', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/only-host'] };
    }],
    ['host path must be absolute', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['relative:/cache:ro'] };
    }],
    ['container path must be absolute', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/cache:relative:ro'] };
    }],
    ['mount mode must be ro or rw', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/cache:/cache:rx'] };
    }],
    ['must not mount GitHub credentials', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/home/bot/.git-credentials:/creds:ro'] };
    }],
    ['must not mount GitHub credentials', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/home/bot/.config/gh:/gh:ro'] };
    }],
    ['must not mount GitHub credentials', (c) => {
      c.defaults.sandbox = { mode: 'docker', extraMounts: ['/tmp/GH_TOKEN:/token:ro'] };
    }],
    // Mounts are validated even when the mode is host, so a stale config cannot hide a bad mount.
    ['must not mount GitHub credentials', (c) => {
      c.defaults.sandbox = { mode: 'host', extraMounts: ['/home/bot/.config/gh:/gh:ro'] };
    }],
  ];

  for (const [expectedText, mutate] of badCases) {
    const cfg = makeValidConfig();
    mutate(cfg);
    assert.throws(
      () => validateConfig(cfg),
      (err) => err instanceof Error && err.message.includes(expectedText),
      `Expected error mentioning "${expectedText}"`
    );
  }
});
