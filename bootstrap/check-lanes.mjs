#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../core/config.mjs';
import { resolveReviewScript } from '../core/skills.mjs';

const CHECK_SPAWN_TIMEOUT_MS = 30 * 60 * 1000;

const HELP = `check-lanes.mjs — run the installed skill's own \`review-pr.mjs --check\`

Usage:
  node bootstrap/check-lanes.mjs [--config <path>] [--profile <name>] [--main-lane <name>] [--debate-lane <name>] [--timeout <dur>] [--help]

This is a thin wrapper around the skill. The skill starts each reviewer on a one-line read-only
brief, reports ok/FAIL, and owns the same-implementer warning. The factory prints that output
unchanged; it never re-detects reviewer identity itself.

Options:
  --config <path>       Factory config (default: FACTORY_CONFIG or ./config/factory.config.json)
  --profile <name>      Check one configured profile instead of every profile
  --main-lane <name>    Check an explicit lane pair without reading profiles (requires --debate-lane)
  --debate-lane <name>  Debate lane for an explicit pair
  --timeout <dur>       Forwarded to review-pr.mjs --check (default: the skill's 5m)
  -h, --help            Show this help
`;

export function parseArgs(argv, env = process.env) {
  const opts = {
    configPath: env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
    profile: null,
    mainLane: null,
    debateLane: null,
    timeout: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('missing value for --config');
      opts.configPath = path.resolve(argv[++i]);
    } else if (arg === '--profile') {
      if (i + 1 >= argv.length) throw new Error('missing value for --profile');
      opts.profile = argv[++i];
    } else if (arg === '--main-lane') {
      if (i + 1 >= argv.length) throw new Error('missing value for --main-lane');
      opts.mainLane = argv[++i];
    } else if (arg === '--debate-lane') {
      if (i + 1 >= argv.length) throw new Error('missing value for --debate-lane');
      opts.debateLane = argv[++i];
    } else if (arg === '--timeout') {
      if (i + 1 >= argv.length) throw new Error('missing value for --timeout');
      opts.timeout = argv[++i];
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if ((opts.mainLane && !opts.debateLane) || (!opts.mainLane && opts.debateLane)) {
    throw new Error('--main-lane and --debate-lane must be provided together');
  }
  if (opts.profile && (opts.mainLane || opts.debateLane)) {
    throw new Error('--profile cannot be combined with --main-lane/--debate-lane');
  }
  return opts;
}

export function buildSkillCheckArgs({ mainLane, debateLane, timeout = null }) {
  const args = ['--check', '--main-lane', mainLane, '--debate-lane', debateLane];
  if (timeout) args.push('--timeout', timeout);
  return args;
}

/**
 * Run the installed skill's `--check` and show its output. `stream` inherits the terminal so the
 * skill's progress and warning lines appear live; tests pass `stream: false` and capture instead.
 */
export function runLaneCheck({
  script,
  mainLane,
  debateLane,
  timeout = null,
  env = process.env,
  spawn = spawnSync,
  stream = true,
  write = (chunk) => process.stdout.write(chunk),
  writeError = (chunk) => process.stderr.write(chunk),
}) {
  if (!script) {
    const error = 'reviewScript is not configured or installed (run `npm run bootstrap`)';
    writeError(`${error}\n`);
    return { status: 2, exitCode: null, signal: null, error };
  }

  const res = spawn(process.execPath, [script, ...buildSkillCheckArgs({ mainLane, debateLane, timeout })], {
    stdio: stream ? 'inherit' : 'pipe',
    encoding: 'utf8',
    env,
    timeout: CHECK_SPAWN_TIMEOUT_MS,
  });

  if (res.error) {
    const error = `failed to start review-pr.mjs: ${res.error.message}`;
    writeError(`${error}\n`);
    return { status: 1, exitCode: null, signal: null, error };
  }

  if (!stream) {
    if (res.stdout) write(res.stdout);
    if (res.stderr) writeError(res.stderr);
  }

  return {
    status: res.status === 0 ? 0 : 1,
    exitCode: res.status,
    signal: res.signal ?? null,
  };
}

/** Resolve which lane pairs to check. The skill owns every identity decision. */
export function resolveChecks({ config, profileName = null, mainLane = null, debateLane = null }) {
  if (mainLane && debateLane) {
    return [{ name: '(explicit)', mainLane, debateLane, env: {} }];
  }

  if (!config) {
    throw new Error('no config found; pass --main-lane and --debate-lane, or run `npm run setup`');
  }

  if (profileName) {
    const profile = config.profiles?.[profileName];
    if (!profile) throw new Error(`unknown profile "${profileName}"`);
    return [{
      name: profileName,
      mainLane: profile.mainLane,
      debateLane: profile.debateLane,
      env: profile.env || {},
    }];
  }

  const entries = Object.entries(config.profiles || {});
  if (entries.length === 0) throw new Error('config has no profiles to check');
  return entries.map(([name, profile]) => ({
    name,
    mainLane: profile.mainLane,
    debateLane: profile.debateLane,
    env: profile.env || {},
  }));
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  let config = null;
  if (!opts.mainLane && fs.existsSync(opts.configPath)) {
    try {
      config = loadConfig(opts.configPath);
    } catch (err) {
      console.error(`Invalid config (${opts.configPath}): ${err.message}`);
      process.exit(2);
    }
  } else if (!opts.mainLane) {
    console.error(`No config at ${opts.configPath}; run \`npm run setup\` or pass --main-lane/--debate-lane.`);
    process.exit(2);
  }

  let checks;
  try {
    checks = resolveChecks({
      config,
      profileName: opts.profile,
      mainLane: opts.mainLane,
      debateLane: opts.debateLane,
    });
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  const script = resolveReviewScript(config?.defaults?.reviewScript ?? null);
  if (!script) {
    console.error('reviewScript is not configured or installed (run `npm run bootstrap`)');
    process.exit(2);
  }

  let failed = 0;
  for (const check of checks) {
    console.log(`\n→ ${check.name}: ${check.mainLane} vs ${check.debateLane}`);
    const result = runLaneCheck({
      script,
      mainLane: check.mainLane,
      debateLane: check.debateLane,
      timeout: opts.timeout,
      env: { ...process.env, ...check.env },
    });
    if (result.status !== 0) {
      failed += 1;
      console.error(`✗ ${check.name}: lane check failed`);
    } else {
      console.log(`✓ ${check.name}: lane check passed`);
    }
  }

  process.exit(failed === 0 ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
