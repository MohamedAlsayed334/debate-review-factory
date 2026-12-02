import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findSkillFile } from '../core/skills.mjs';
import { buildLaneEntry, buildSystemdUnits, buildWorkflowYaml, loadGlobalLanesDoc, upsertLaneViaDelegateSetup } from '../setup/lib.mjs';

test('setup helpers build lane entries, quoted workflow yaml without inline expressions, and quoted systemd units', () => {
  assert.deepEqual(
    buildLaneEntry({ implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }),
    { implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }
  );
  assert.deepEqual(
    buildLaneEntry({ implementer: 'agy', effort: 'medium' }),
    { implementer: 'agy', effort: 'medium' }
  );

  const yml = buildWorkflowYaml({
    factoryDir: '/opt/my factory',
    configPath: '/opt/my factory/config/factory.config.json',
    nodePath: '/usr/local/bin/node',
    runnerLabel: '[self-hosted, debate-review]',
  });
  assert.match(yml, /runs-on: \[self-hosted, debate-review\]/);
  assert.match(yml, /FACTORY_REPO: \$\{\{ github\.repository \}\}/);
  assert.match(yml, /"\/usr\/local\/bin\/node" "\/opt\/my factory\/ci\/ci-run\.mjs"/);
  const runSection = yml.split('run: |')[1];
  assert.equal(runSection.includes('${{'), false);

  const units = buildSystemdUnits({
    user: 'bot',
    factoryDir: '/opt/my factory',
    configPath: '/opt/my factory/config/factory.config.json',
    nodePath: '/usr/local/bin/node',
    pathEnv: '/usr/local/bin:/usr/bin',
  });
  assert.match(units.service, /User=bot/);
  assert.match(units.service, /EnvironmentFile=\/home\/bot\/\.config\/debate-review-factory\.env/);
  assert.match(units.service, /ExecStart="\/usr\/local\/bin\/node" "\/opt\/my factory\/poller\/poll\.mjs"/);
  assert.match(units.timer, /OnUnitInactiveSec=3min/);
});

test('upsertLaneViaDelegateSetup strips source field, ignores project lanes, and throws on corrupt config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-setup-'));
  const storeFile = path.join(dir, 'global.json');
  fs.writeFileSync(storeFile, JSON.stringify({ version: 'delegate-fleet.v1', lanes: { old: { implementer: 'agy' } } }));

  // Faithful mock mimicking real delegate-setup/scripts/config.mjs (adds source & rejects unknown fields)
  const mockConfigScript = path.join(dir, 'config.mjs');
  fs.writeFileSync(
    mockConfigScript,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'load') {
  const doc = JSON.parse(fs.readFileSync(${JSON.stringify(storeFile)}, 'utf8'));
  const lanes = {};
  for (const [k, v] of Object.entries(doc.lanes)) lanes[k] = { ...v, source: 'global' };
  lanes['proj-only'] = { implementer: 'claude', source: 'project' };
  process.stdout.write(JSON.stringify({ version: 'delegate-fleet.v1', lanes }));
  process.exit(0);
}
if (args[0] === 'write' && args[1] === '--scope' && args[2] === 'global') {
  const payload = JSON.parse(fs.readFileSync(args[3], 'utf8'));
  for (const [k, v] of Object.entries(payload.lanes)) {
    if ('source' in v) {
      process.stderr.write(\`lane \${k} has unknown field "source"\\n\`);
      process.exit(2);
    }
  }
  fs.copyFileSync(args[3], ${JSON.stringify(storeFile)});
  process.exit(0);
}
process.exit(2);
`
  );

  try {
    const lanes = upsertLaneViaDelegateSetup({
      delegateConfigScript: mockConfigScript,
      laneName: 'review-debate',
      laneEntry: buildLaneEntry({ implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }),
    });
    assert.ok(lanes.old);
    assert.equal(lanes['proj-only'], undefined);
    assert.equal(lanes['review-debate'].model, 'opencode/big-pickle');

    const saved = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
    assert.equal(saved.lanes.old.source, undefined);
    assert.equal(saved.lanes['proj-only'], undefined);
    assert.equal(saved.lanes['review-debate'].variant, 'high');

    // Corrupt config must throw instead of wiping
    fs.writeFileSync(storeFile, '{corrupt');
    assert.throws(() => loadGlobalLanesDoc(mockConfigScript), /failed to load/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('upsertLaneViaDelegateSetup works against the real delegate-setup config.mjs when installed', (t) => {
  const realScript = findSkillFile('delegate-setup', path.join('scripts', 'config.mjs'));
  if (!realScript) {
    t.skip('delegate-setup/scripts/config.mjs not installed');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-real-xdg-'));
  const origXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;

  try {
    upsertLaneViaDelegateSetup({
      delegateConfigScript: realScript,
      laneName: 'test-main',
      laneEntry: buildLaneEntry({ implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }),
    });
    const lanes = upsertLaneViaDelegateSetup({
      delegateConfigScript: realScript,
      laneName: 'test-debate',
      laneEntry: buildLaneEntry({ implementer: 'opencode', model: 'opencode/deepseek-v4-flash-free', variant: 'medium' }),
    });
    assert.equal(lanes['test-main'].model, 'opencode/big-pickle');
    assert.equal(lanes['test-debate'].model, 'opencode/deepseek-v4-flash-free');
  } finally {
    if (origXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = origXdg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
