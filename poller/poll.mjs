#!/usr/bin/env node
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createAuthEnvProvider } from '../core/app-token.mjs';
import { loadConfig } from '../core/config.mjs';
import { reviewIfEligible } from '../core/review.mjs';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;

const HELP = `poll.mjs — poll configured GitHub repos for PRs needing debate-review

Usage:
  node poller/poll.mjs [--config <path>] [--dry-run] [--help]

Environment:
  FACTORY_CONFIG   Path to factory.config.json (default: ./config/factory.config.json)
`;

export function parseArgs(argv) {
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

export async function listOpenPRNumbers(repo, authEnv = null) {
  const env = authEnv ? { ...process.env, ...authEnv } : process.env;
  const { stdout } = await execFileAsync(
    'gh',
    ['api', `repos/${repo}/pulls?state=open&per_page=100`, '--paginate', '-q', '.[].number'],
    { env, timeout: GH_TIMEOUT_MS }
  );
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => Number(line))
    .filter((n) => Number.isInteger(n) && n > 0);
}

export async function runPoll({
  config,
  dryRun = false,
  listPRs = listOpenPRNumbers,
  review = reviewIfEligible,
  getAuthEnv = createAuthEnvProvider(config.identity),
  log = console.log,
  errorLog = console.error,
  isShuttingDown = () => false,
}) {
  let pollRepos = 0;
  let authFailures = 0;

  for (const [repo, repoCfg] of Object.entries(config.repos)) {
    if (isShuttingDown()) break;
    if (repoCfg.trigger !== 'poll' && repoCfg.trigger !== 'both') continue;
    pollRepos += 1;

    let authEnv = null;
    try {
      authEnv = await getAuthEnv();
    } catch (err) {
      authFailures += 1;
      errorLog(`${repo}: failed to obtain GitHub auth (${err.message}), skipping`);
      continue;
    }

    let prNumbers;
    try {
      prNumbers = await listPRs(repo, authEnv);
    } catch (err) {
      errorLog(`${repo}: failed to list PRs (${err.message}), skipping`);
      continue;
    }

    for (const prNumber of prNumbers) {
      if (isShuttingDown()) break;
      try {
        const res = await review({
          config,
          repo,
          prNumber,
          source: 'poll',
          dryRun,
          getAuthEnv,
          log,
        });
        if (dryRun && res.stdoutTail) {
          process.stdout.write(`\n--- dry-run ${repo}#${prNumber} ---\n${res.stdoutTail}\n`);
        }
      } catch (err) {
        errorLog(`${repo}#${prNumber}: unexpected error (${err.message})`);
      }
    }
  }

  return { pollRepos, authFailures };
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

  let shuttingDown = false;
  const markShutdown = () => {
    shuttingDown = true;
  };
  process.on('SIGINT', markShutdown);
  process.on('SIGTERM', markShutdown);

  try {
    const summary = await runPoll({ config, dryRun: opts.dryRun, isShuttingDown: () => shuttingDown });
    if (summary.pollRepos > 0 && summary.authFailures === summary.pollRepos) {
      process.exit(1);
    }
  } finally {
    process.removeListener('SIGINT', markShutdown);
    process.removeListener('SIGTERM', markShutdown);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
