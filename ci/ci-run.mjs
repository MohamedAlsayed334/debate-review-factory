#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthEnvProvider } from '../core/app-token.mjs';
import { isValidRepoName, loadConfig } from '../core/config.mjs';
import { reviewIfEligible } from '../core/review.mjs';

const HELP = `ci-run.mjs — run debate-review for one PR triggered by GitHub Actions

Usage:
  node ci/ci-run.mjs [--repo <owner/repo>] [--pr <number>] [--config <path>] [--dry-run] [--help]

Environment:
  FACTORY_REPO         Target repository (owner/repo); falls back to GITHUB_REPOSITORY or GITHUB_EVENT_PATH
  FACTORY_PR           PR number; falls back to pull_request.number in GITHUB_EVENT_PATH
  FACTORY_CONFIG       Path to factory.config.json (default: ./config/factory.config.json)
  GITHUB_EVENT_PATH    Optional GitHub Actions event JSON file
`;

export function parseArgs(argv) {
  const opts = {
    dryRun: false,
    repo: null,
    pr: null,
    configPath: process.env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--repo') {
      if (i + 1 >= argv.length) throw new Error('missing value for --repo');
      opts.repo = argv[++i];
    } else if (arg === '--pr') {
      if (i + 1 >= argv.length) throw new Error('missing value for --pr');
      opts.pr = argv[++i];
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) throw new Error('missing value for --config');
      opts.configPath = path.resolve(argv[++i]);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

export function resolveCiTarget(opts, env = process.env) {
  let repo = opts.repo || env.FACTORY_REPO || env.GITHUB_REPOSITORY || null;
  let prRaw = opts.pr || env.FACTORY_PR || null;

  if ((!repo || !prRaw) && env.GITHUB_EVENT_PATH && fs.existsSync(env.GITHUB_EVENT_PATH)) {
    let event;
    try {
      event = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    } catch (err) {
      throw new Error(`Invalid JSON in GITHUB_EVENT_PATH (${env.GITHUB_EVENT_PATH}): ${err.message}`);
    }
    if (!repo && event?.repository?.full_name) {
      repo = event.repository.full_name;
    }
    if (!prRaw && event?.pull_request?.number) {
      prRaw = String(event.pull_request.number);
    }
  }

  if (!isValidRepoName(repo)) {
    throw new Error(`Invalid or missing repository "${repo ?? ''}" (expected OWNER/REPO)`);
  }
  const prNumber = Number(prRaw);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    throw new Error(`Invalid or missing PR number "${prRaw ?? ''}"`);
  }

  return { repo, prNumber };
}

export async function runCi({
  config,
  repo,
  prNumber,
  dryRun = false,
  review = reviewIfEligible,
  getAuthEnv = createAuthEnvProvider(config.identity),
  log = console.log,
}) {
  const res = await review({
    config,
    repo,
    prNumber,
    source: 'ci',
    dryRun,
    getAuthEnv,
    log,
  });

  if (dryRun && res.stdoutTail) {
    process.stdout.write(`\n--- dry-run ${repo}#${prNumber} ---\n${res.stdoutTail}\n`);
  }

  const failingOutcomes = new Set(['failed', 'dry-run-failed', 'interrupted']);
  return {
    result: res,
    exitCode: failingOutcomes.has(res.outcome) ? 1 : 0,
  };
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  let target;
  try {
    target = resolveCiTarget(opts);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  let config;
  try {
    config = loadConfig(opts.configPath);
  } catch (err) {
    console.error(`Invalid config (${opts.configPath}): ${err.message}`);
    process.exit(2);
  }

  const { exitCode } = await runCi({
    config,
    repo: target.repo,
    prNumber: target.prNumber,
    dryRun: opts.dryRun,
  });
  process.exit(exitCode);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
