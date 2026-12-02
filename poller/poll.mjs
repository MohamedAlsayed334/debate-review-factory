#!/usr/bin/env node
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig } from '../core/config.mjs';
import { reviewIfEligible } from '../core/review.mjs';

const execFileAsync = promisify(execFile);

const HELP = `poll.mjs — poll configured GitHub repos for PRs needing debate-review

Usage:
  node poller/poll.mjs [--config <path>] [--dry-run] [--help]

Environment:
  FACTORY_CONFIG   Path to factory.config.json (default: ./config/factory.config.json)
`;

function parseArgs(argv) {
  const opts = { dryRun: false, configPath: process.env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json') };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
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

async function listOpenPRs(repo) {
  const { stdout } = await execFileAsync('gh', [
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--limit',
    '50',
    '--json',
    'number',
  ]);
  return JSON.parse(stdout);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  let config;
  try {
    config = loadConfig(opts.configPath);
  } catch (err) {
    console.error(`Invalid config (${opts.configPath}): ${err.message}`);
    process.exit(2);
  }

  for (const [repo, repoCfg] of Object.entries(config.repos)) {
    if (repoCfg.trigger !== 'poll' && repoCfg.trigger !== 'both') continue;

    let prs;
    try {
      prs = await listOpenPRs(repo);
    } catch (err) {
      console.error(`${repo}: failed to list PRs (${err.message}), skipping`);
      continue;
    }

    for (const pr of prs) {
      try {
        const res = await reviewIfEligible({
          config,
          repo,
          prNumber: pr.number,
          source: 'poll',
          dryRun: opts.dryRun,
        });
        if (opts.dryRun && res.stdoutTail) {
          process.stdout.write(`\n--- dry-run ${repo}#${pr.number} ---\n${res.stdoutTail}\n`);
        }
      } catch (err) {
        console.error(`${repo}#${pr.number}: unexpected error (${err.message})`);
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
