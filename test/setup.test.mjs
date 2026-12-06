import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findSkillFile } from '../core/skills.mjs';
import { buildBootstrapArgs, buildLaneEntry, buildSystemdUnits, buildWorkflowYaml, loadGlobalLanesDoc, resolveSetupUser, runAsync, upsertLaneViaDelegateSetup } from '../setup/lib.mjs';
import { computeWindow, filterOptions, fitLine, formatDisplayPath, selectMany, visibleLength, withSpinner } from '../setup/ui.mjs';

test('setup helpers build lane entries, quoted workflow yaml without inline expressions, and quoted systemd units', () => {
  assert.deepEqual(
    buildLaneEntry({ implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }),
    { implementer: 'opencode', model: 'opencode/big-pickle', variant: 'high' }
  );
  assert.deepEqual(
    buildLaneEntry({ implementer: 'agy', effort: 'medium' }),
    { implementer: 'agy', effort: 'medium' }
  );

  assert.deepEqual(
    buildBootstrapArgs('/opt/factory/bootstrap/install.mjs', '/tmp/factory.config.json'),
    ['/opt/factory/bootstrap/install.mjs', '--config', '/tmp/factory.config.json']
  );
  assert.deepEqual(
    buildBootstrapArgs('/opt/factory/bootstrap/install.mjs', ''),
    ['/opt/factory/bootstrap/install.mjs']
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
    homeDir: '/home/bot',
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

test('setup UI windowing and live filtering handle large model lists cleanly', () => {
  assert.deepEqual(computeWindow(5, 2, 12), { start: 0, end: 5 });
  assert.deepEqual(computeWindow(100, 0, 12), { start: 0, end: 12 });
  assert.deepEqual(computeWindow(100, 99, 12), { start: 88, end: 100 });
  assert.deepEqual(computeWindow(100, 50, 12), { start: 44, end: 56 });

  const opts = [
    { label: 'opencode/big-pickle', value: 'opencode/big-pickle' },
    { label: 'opencode/deepseek-v4.1-flash-free', value: 'opencode/deepseek-v4.1-flash-free' },
    { label: 'anthropic/claude-sonnet-4-6', value: 'anthropic/claude-sonnet-4-6' },
  ];
  assert.equal(filterOptions(opts, 'pickle').length, 1);
  assert.equal(filterOptions(opts, 'opencode free').length, 1);
  assert.equal(filterOptions(opts, '').length, 3);

  const longAnsi = `\x1b[1m${'x'.repeat(100)}\x1b[0m`;
  const fitted = fitLine(longAnsi, 80);
  assert.ok(visibleLength(fitted) <= 79);
  assert.ok(fitted.endsWith('\x1b[0m'));

  assert.equal(
    formatDisplayPath('/home/u/proj/config/factory.config.json', '/home/u/proj', '/home/u'),
    './config/factory.config.json'
  );
  assert.equal(
    formatDisplayPath('/home/u/.agents/skills/debate-review', '/home/u/proj', '/home/u'),
    '~/.agents/skills/debate-review'
  );
  assert.equal(
    formatDisplayPath('/etc/systemd/system/foo.service', '/home/u/proj', '/home/u'),
    '/etc/systemd/system/foo.service'
  );
});

test('selectMany non-TTY fallback dedupes and supports minSelected=0', async () => {
  // Verify non-TTY fallback behavior in subprocess so stdin is cleanly piped
  const { spawnSync } = await import('node:child_process');
  const uiUrl = new URL('../setup/ui.mjs', import.meta.url).href;
  const script = `
    import assert from 'node:assert/strict';
    import { selectMany } from ${JSON.stringify(uiUrl)};
    const picked = await selectMany({
      title: 'Pick repos',
      options: [{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }],
      initialSelected: ['stale-item', 'a'],
      minSelected: 0,
    });
    console.log('OUT=' + JSON.stringify(picked));
  `;
  const rNone = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: '0\n',
    encoding: 'utf8',
  });
  assert.equal(rNone.status, 0);
  assert.ok(rNone.stdout.trim().endsWith('OUT=[]'));

  const rDup = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    input: '1, 1, 2\n',
    encoding: 'utf8',
  });
  assert.equal(rDup.status, 0);
  assert.ok(rDup.stdout.trim().endsWith('OUT=["a","b"]'));
});

test('buildSystemdUnits supports custom pollIntervalMin and runAsync/withSpinner work cleanly', async () => {
  const units5 = buildSystemdUnits({
    user: 'bot',
    factoryDir: '/opt/factory',
    configPath: '/opt/factory/config/factory.config.json',
    pollIntervalMin: 5,
  });
  assert.match(units5.timer, /every 5 minutes/);
  assert.match(units5.timer, /OnUnitInactiveSec=5min/);

  const units1 = buildSystemdUnits({
    user: 'bot',
    factoryDir: '/opt/factory',
    configPath: '/opt/factory/config/factory.config.json',
    pollIntervalMin: 1,
  });
  assert.match(units1.timer, /every 1 minute\b/);
  assert.match(units1.timer, /OnUnitInactiveSec=1min/);

  const res = await runAsync(process.execPath, ['-e', 'process.stdout.write("hello")']);
  assert.equal(res.status, 0);
  assert.equal(res.stdout, 'hello');

  const val = await withSpinner('Testing spinner', async () => 42);
  assert.equal(val, 42);

  await assert.rejects(
    () => withSpinner('Failing spinner', async () => { throw new Error('boom'); }),
    /boom/
  );

  assert.equal(resolveSetupUser({ userInfo: () => ({ username: 'alice' }), env: {} }), 'alice');
  assert.equal(
    resolveSetupUser({
      userInfo: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
      env: { LOGNAME: 'bob' },
    }),
    'bob'
  );
  assert.equal(
    resolveSetupUser({
      userInfo: () => { throw new Error('uv_os_get_passwd ENOENT'); },
      env: {},
    }),
    'container'
  );
});
