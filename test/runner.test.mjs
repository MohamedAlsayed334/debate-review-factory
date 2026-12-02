import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runReview } from '../core/runner.mjs';

test('runReview uses process.execPath, strips FACTORY_CONFIG, passes stageTimeoutSec, and kills hung process groups', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-runner-'));
  const script = path.join(dir, 'script.mjs');
  const envOut = path.join(dir, 'env.json');

  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  args: process.argv.slice(2),
  hasFactoryCfg: 'FACTORY_CONFIG' in process.env,
  custom: process.env.CUSTOM_VAR || null,
}));
if (process.argv.includes('--hang')) {
  await new Promise((r) => setTimeout(r, 10000));
}
`
  );

  const origFactoryCfg = process.env.FACTORY_CONFIG;
  process.env.FACTORY_CONFIG = '/secret/path.json';
  try {
    // Run with empty PATH to prove process.execPath does not depend on PATH
    const r1 = runReview({
      script,
      prUrl: 'https://github.com/o/r/pull/1',
      mainLane: 'lane-a',
      debateLane: 'lane-b',
      env: { PATH: '', CUSTOM_VAR: 'ok' },
      stageTimeoutSec: 900,
      timeoutSec: 30,
    });
    const res1 = await r1.promise;
    assert.equal(res1.exitCode, 0);

    const recorded = JSON.parse(fs.readFileSync(envOut, 'utf8'));
    assert.equal(recorded.hasFactoryCfg, false);
    assert.equal(recorded.custom, 'ok');
    assert.ok(recorded.args.includes('--main-lane'));
    assert.ok(recorded.args.includes('lane-a'));
    assert.ok(recorded.args.includes('900s'));

    // Timeout watchdog terminates a hung child
    fs.writeFileSync(
      script,
      'await new Promise((r) => setTimeout(r, 10000));'
    );
    const r2 = runReview({
      script,
      prUrl: 'https://github.com/o/r/pull/1',
      mainLane: 'a',
      debateLane: 'b',
      stageTimeoutSec: 1,
      timeoutSec: 0.15,
    });
    const res2 = await r2.promise;
    assert.equal(res2.timedOut, true);
  } finally {
    if (origFactoryCfg === undefined) delete process.env.FACTORY_CONFIG;
    else process.env.FACTORY_CONFIG = origFactoryCfg;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
