#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from '../core/config.mjs';
import { findSkillFile, resolveReviewScript } from '../core/skills.mjs';
import { runAsync } from '../setup/lib.mjs';
import { withSpinner } from '../setup/ui.mjs';

const PROBE_TIMEOUT_MS = 15_000;
const DISCOVER_TIMEOUT_MS = 60_000;

const HELP = `bootstrap — install required skills and verify tools/config on this machine

Usage:
  node bootstrap/install.mjs [--check-only] [--update] [--config <path>] [--help]

Options:
  --check-only      Verify installed skills, CLIs, and config without running \`npx skills add\`
  --update          Re-install/update \`debate-review\` and \`delegate-skills\` globally
  --config <path>   Validate a factory config file and its configured lanes (default: ./config/factory.config.json)
  -h, --help        Show this help
`;

function parseArgs(argv) {
  const opts = {
    forceUpdate: false,
    checkOnly: false,
    forSetup: false,
    configPath: process.env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--update') {
      opts.forceUpdate = true;
    } else if (arg === '--check-only') {
      opts.checkOnly = true;
    } else if (arg === '--for-setup') {
      opts.forSetup = true;
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) {
        console.error('missing value for --config');
        process.exit(2);
      }
      opts.configPath = path.resolve(argv[++i]);
    } else {
      console.error(`unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function runOrThrow(cmd, cmdArgs, label) {
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', stdio: 'inherit' });
  if (res.error) {
    throw new Error(`${label} failed to launch: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    throw new Error(`Node.js >= 18 required, found ${process.versions.node}`);
  }
  console.log(`✓ Node.js ${process.versions.node} (${process.execPath})`);
}

function checkBinary(name, versionArgs = ['--version']) {
  const res = spawnSync(name, versionArgs, { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (res.error) {
    throw new Error(`Required tool "${name}" failed: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`Required tool "${name}" exited ${res.status}: ${(res.stderr || '').trim()}`);
  }
  const firstLine = (res.stdout || res.stderr || '').trim().split('\n')[0];
  console.log(`✓ ${name}: ${firstLine}`);
}

function ensureSkills({ forceUpdate, checkOnly, configuredReviewScript }) {
  let reviewScript = resolveReviewScript(configuredReviewScript);
  let discoverScript = findSkillFile('delegate-setup', path.join('scripts', 'discover.mjs'));

  if (!checkOnly && !configuredReviewScript && (forceUpdate || !reviewScript)) {
    console.log('→ Installing debate-review skill (amElnagdy/review-skills)...');
    runOrThrow(
      'npx',
      ['--yes', 'skills', 'add', 'amElnagdy/review-skills', '-g', '-s', 'debate-review', '-a', '*', '-y'],
      'install review-skills'
    );
    reviewScript = resolveReviewScript(null);
  }

  if (!checkOnly && (forceUpdate || !discoverScript)) {
    console.log('→ Installing delegate-skills (amElnagdy/delegate-skills)...');
    runOrThrow(
      'npx',
      ['--yes', 'skills', 'add', 'amElnagdy/delegate-skills', '-g', '-s', '*', '-a', '*', '-y'],
      'install delegate-skills'
    );
    discoverScript = findSkillFile('delegate-setup', path.join('scripts', 'discover.mjs'));
  }

  if (!reviewScript || !fs.existsSync(reviewScript)) {
    throw new Error('debate-review/scripts/review-pr.mjs not found');
  }
  if (!discoverScript || !fs.existsSync(discoverScript)) {
    throw new Error('delegate-setup/scripts/discover.mjs not found');
  }

  console.log(`✓ review-pr.mjs: ${reviewScript}`);
  console.log(`✓ delegate-setup: ${path.dirname(path.dirname(discoverScript))}`);
  return { reviewScript, discoverScript };
}

function loadConfiguredLanes() {
  const configScript = findSkillFile('delegate-setup', path.join('scripts', 'config.mjs'));
  if (!configScript) return {};
  const cfg = spawnSync(process.execPath, [configScript, 'load'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
  if (cfg.status !== 0 || !cfg.stdout) return {};
  try {
    const parsed = JSON.parse(cfg.stdout);
    return parsed.lanes || {};
  } catch {
    return {};
  }
}

async function summarizeCliAndLanes(discoverScript, lanes) {
  const found = await withSpinner(
    'Discovering reviewer CLIs...',
    async () => {
      const disc = await runAsync(process.execPath, [discoverScript], { encoding: 'utf8', timeout: DISCOVER_TIMEOUT_MS });
      if (disc.status !== 0 || !disc.stdout) return [];
      try {
        const report = JSON.parse(disc.stdout);
        return report.discovered || [];
      } catch {
        return [];
      }
    },
    {
      successText: (items) => `Discovered reviewer CLIs (${items.length})`,
    }
  );
  for (const item of found) {
    const auth = item.authenticated === true ? 'authenticated' : item.authenticated === false ? 'not logged in' : 'auth unknown';
    const modelCount = item.models?.values?.length ?? 0;
    console.log(`  - ${item.key} (${item.version || 'installed'}) [${auth}, ${modelCount} models]`);
  }

  const entries = Object.entries(lanes);
  console.log(`\nConfigured delegate lanes (${entries.length}):`);
  if (entries.length === 0) {
    console.log('  (none yet — configure any two lanes via delegate-setup)');
  } else {
    for (const [name, lane] of entries) {
      console.log(`  - ${name}: ${lane.implementer}${lane.model ? ` (${lane.model})` : ''}`);
    }
  }

  const ghOk = await withSpinner(
    'Checking gh CLI authentication...',
    async () => {
      const ghAuth = await runAsync('gh', ['auth', 'status'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
      return ghAuth.status === 0;
    },
    {
      successText: (ok) => (ok ? 'gh CLI is authenticated' : 'gh CLI is not logged in yet (run `gh auth login`)'),
    }
  );
  void ghOk;
}

function validateFactoryConfigAndLanes(configPath, loadedConfig, lanes) {
  if (!loadedConfig) {
    console.log(`\n! No config file at ${configPath} yet (copy config/factory.config.example.json to get started)`);
    return;
  }
  const missingLanes = [];
  for (const [profileName, profile] of Object.entries(loadedConfig.profiles)) {
    if (!lanes[profile.mainLane]) missingLanes.push(`${profileName}.mainLane (${profile.mainLane})`);
    if (!lanes[profile.debateLane]) missingLanes.push(`${profileName}.debateLane (${profile.debateLane})`);
  }
  if (missingLanes.length > 0) {
    throw new Error(`Config references unconfigured delegate lane(s): ${missingLanes.join(', ')}`);
  }
  console.log(`✓ Config valid and all profile lanes exist (${configPath})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let loadedConfig = null;
  if (fs.existsSync(opts.configPath)) {
    loadedConfig = loadConfig(opts.configPath);
  }

  checkNodeVersion();
  checkBinary('git');
  checkBinary('gh');
  const { discoverScript } = ensureSkills({
    forceUpdate: opts.forceUpdate,
    checkOnly: opts.checkOnly,
    configuredReviewScript: loadedConfig?.defaults?.reviewScript ?? null,
  });

  if (!opts.forSetup) {
    const lanes = loadConfiguredLanes();
    await summarizeCliAndLanes(discoverScript, lanes);
    validateFactoryConfigAndLanes(opts.configPath, loadedConfig, lanes);
  } else if (loadedConfig) {
    const lanes = loadConfiguredLanes();
    validateFactoryConfigAndLanes(opts.configPath, loadedConfig, lanes);
  }
}

main().catch((err) => {
  console.error(`bootstrap failed: ${err.message}`);
  process.exit(1);
});
