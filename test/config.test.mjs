import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig, resolveRepo, validateConfig } from '../core/config.mjs';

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
      reviewTimeoutSec: 2700,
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
  assert.equal(resolved.limits.dailyLimit, 10);
  assert.equal(resolved.onTooLarge, 'block');
  assert.equal(resolved.profile.mainLane, 'oc-model-a');
  assert.equal(resolved.profile.debateLane, 'oc-model-b');
  assert.equal(resolveRepo(cfg, 'Alice/Other'), null);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('config omits optional stateDir and reviewScript cleanly', () => {
  const raw = {
    schemaVersion: 1,
    profiles: {
      def: { mainLane: 'a', debateLane: 'b', onFindings: 'comment' },
    },
    repos: {
      'owner/repo': { profile: 'def', trigger: 'poll', authors: ['owner'] },
    },
  };
  const cfg = validateConfig(raw, '/tmp/factory/config/factory.config.json');
  assert.equal(cfg.defaults.stateDir, '/tmp/factory/state');
  assert.equal(cfg.identity.mode, 'gh');
});

test('config validation rejects invalid fields with clear names', () => {
  const badCases = [
    ['schemaVersion', (c) => { c.schemaVersion = 2; }],
    ['defaults.reviewScript', (c) => { c.defaults.reviewScript = 'relative/review-pr.mjs'; }],
    ['defaults.stateDir', (c) => { c.defaults.stateDir = 'relative/state'; }],
    ['defaults.maxChangedFiles', (c) => { c.defaults.maxChangedFiles = 0; }],
    ['defaults.debounceSec', (c) => { c.defaults.debounceSec = 9999; }],
    ['Unknown key', (c) => { c.extraTop = true; }],
    ['Unknown key', (c) => { c.profiles['opencode-pair'].extra = 1; }],
    ['Invalid profile name', (c) => { c.profiles['Bad_Name'] = c.profiles['opencode-pair']; }],
    ['must be different', (c) => { c.profiles['opencode-pair'].debateLane = 'oc-model-a'; }],
    ['secret', (c) => { c.profiles['opencode-pair'].env.MY_API_KEY = 'abc'; }],
    ['secret', (c) => { c.profiles['opencode-pair'].env.GH_TOKEN = 'abc'; }],
    ['unknown profile', (c) => { c.repos['Alice/My-Repo'].profile = 'nope'; }],
    ['trigger', (c) => { c.repos['Alice/My-Repo'].trigger = 'webhook'; }],
    ['authors', (c) => { c.repos['Alice/My-Repo'].authors = []; }],
    ['privateKeyPath', (c) => {
      c.identity = { mode: 'github-app', appId: '1', installationId: '2', privateKeyPath: 'rel.pem' };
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
