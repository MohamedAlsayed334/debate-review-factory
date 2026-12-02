#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { findSkillFile, resolveReviewScript } from '../core/skills.mjs';

const args = new Set(process.argv.slice(2));
const forceUpdate = args.has('--update');
const checkOnly = args.has('--check-only');

function runOrThrow(cmd, cmdArgs, label) {
  const res = spawnSync(cmd, cmdArgs, { encoding: 'utf8', stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 18) {
    throw new Error(`Node.js >= 18 required, found ${process.versions.node}`);
  }
  console.log(`✓ Node.js ${process.versions.node}`);
}

function checkBinary(name, versionArgs = ['--version']) {
  const res = spawnSync(name, versionArgs, { encoding: 'utf8' });
  if (res.error || res.status !== 0) {
    throw new Error(`Required tool "${name}" not found or failed`);
  }
  const firstLine = (res.stdout || res.stderr || '').trim().split('\n')[0];
  console.log(`✓ ${name}: ${firstLine}`);
}

function ensureSkills() {
  let reviewScript = resolveReviewScript(null);
  let discoverScript = findSkillFile('delegate-setup', path.join('scripts', 'discover.mjs'));

  if (!checkOnly && (forceUpdate || !reviewScript)) {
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
    throw new Error('debate-review/scripts/review-pr.mjs not found after install');
  }
  if (!discoverScript || !fs.existsSync(discoverScript)) {
    throw new Error('delegate-setup/scripts/discover.mjs not found after install');
  }

  console.log(`✓ review-pr.mjs: ${reviewScript}`);
  console.log(`✓ delegate-setup: ${path.dirname(path.dirname(discoverScript))}`);
  return { reviewScript, discoverScript };
}

function summarizeCliAndLanes(discoverScript) {
  const disc = spawnSync('node', [discoverScript], { encoding: 'utf8' });
  if (disc.status === 0 && disc.stdout) {
    try {
      const report = JSON.parse(disc.stdout);
      const found = report.discovered || [];
      console.log(`\nDiscovered reviewer CLIs (${found.length}):`);
      for (const item of found) {
        const auth = item.authenticated === true ? 'authenticated' : item.authenticated === false ? 'not logged in' : 'auth unknown';
        const modelCount = item.models?.values?.length ?? 0;
        console.log(`  - ${item.key} (${item.version || 'installed'}) [${auth}, ${modelCount} models]`);
      }
    } catch {
      // ignore non-JSON output
    }
  }

  const configScript = findSkillFile('delegate-setup', path.join('scripts', 'config.mjs'));
  if (configScript) {
    const cfg = spawnSync('node', [configScript, 'load'], { encoding: 'utf8' });
    if (cfg.status === 0 && cfg.stdout) {
      try {
        const parsed = JSON.parse(cfg.stdout);
        const lanes = Object.entries(parsed.lanes || {});
        console.log(`\nConfigured delegate lanes (${lanes.length}):`);
        if (lanes.length === 0) {
          console.log('  (none yet — configure any two lanes via delegate-setup)');
        } else {
          for (const [name, lane] of lanes) {
            console.log(`  - ${name}: ${lane.implementer}${lane.model ? ` (${lane.model})` : ''}`);
          }
        }
      } catch {
        // ignore
      }
    }
  }

  const ghAuth = spawnSync('gh', ['auth', 'status'], { encoding: 'utf8' });
  if (ghAuth.status === 0) {
    console.log('\n✓ gh CLI is authenticated');
  } else {
    console.log('\n! gh CLI is not logged in yet (run `gh auth login`, or configure GitHub App identity)');
  }
}

try {
  checkNodeVersion();
  checkBinary('git');
  checkBinary('gh');
  const { discoverScript } = ensureSkills();
  summarizeCliAndLanes(discoverScript);
} catch (err) {
  console.error(`bootstrap failed: ${err.message}`);
  process.exit(1);
}
