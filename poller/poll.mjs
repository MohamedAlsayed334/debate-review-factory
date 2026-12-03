#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthEnvProvider } from '../core/app-token.mjs';
import { loadConfig } from '../core/config.mjs';
import { runGh } from '../core/gh.mjs';
import { reviewIfEligible } from '../core/review.mjs';

const GH_TIMEOUT_MS = 30_000;
const DEFAULT_WATCH_INTERVAL_SEC = 180;
const MIN_WATCH_INTERVAL_SEC = 10;
const MAX_WATCH_INTERVAL_SEC = 86_400;

const HELP = `poll.mjs — poll configured GitHub repos for PRs needing debate-review

Usage:
  node poller/poll.mjs [--config <path>] [--dry-run] [--watch] [--interval <sec>] [--help]

Options:
  --config <path>     Path to factory.config.json (default: ./config/factory.config.json)
  --dry-run           Preview eligible reviews without claiming, posting, or writing .result.json
  --watch             Run continuously in a sequential loop instead of exiting after one pass
  --interval <sec>    Seconds between watch cycles (${MIN_WATCH_INTERVAL_SEC}–${MAX_WATCH_INTERVAL_SEC}, default: ${DEFAULT_WATCH_INTERVAL_SEC}; requires --watch)
  -h, --help          Show this help

Environment:
  FACTORY_CONFIG   Path to factory.config.json (default: ./config/factory.config.json)
`;

export function parseArgs(argv, env = process.env) {
  const opts = {
    dryRun: false,
    watch: false,
    intervalSec: DEFAULT_WATCH_INTERVAL_SEC,
    help: false,
    configPath: env.FACTORY_CONFIG || path.resolve('config', 'factory.config.json'),
  };
  let intervalSet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--watch') {
      opts.watch = true;
    } else if (arg === '--interval') {
      if (i + 1 >= argv.length) {
        throw new Error('missing value for --interval');
      }
      const raw = Number(argv[++i]);
      if (!Number.isInteger(raw) || raw < MIN_WATCH_INTERVAL_SEC || raw > MAX_WATCH_INTERVAL_SEC) {
        throw new Error(`--interval must be an integer between ${MIN_WATCH_INTERVAL_SEC} and ${MAX_WATCH_INTERVAL_SEC} seconds`);
      }
      opts.intervalSec = raw;
      intervalSet = true;
    } else if (arg === '--config') {
      if (i + 1 >= argv.length) {
        throw new Error('missing value for --config');
      }
      opts.configPath = path.resolve(argv[++i]);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  if (intervalSet && !opts.watch) {
    throw new Error('--interval requires --watch');
  }
  return opts;
}

export async function listOpenPRNumbers(repo, authEnv = null) {
  const env = authEnv ? { ...process.env, ...authEnv } : process.env;
  const { stdout } = await runGh(
    ['api', `repos/${repo}/pulls?state=open&per_page=100`, '--paginate', '-q', '.[].number'],
    { env, timeoutMs: GH_TIMEOUT_MS }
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

export function sleepAbortable(ms, signal) {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run poll cycles sequentially until `isShuttingDown()` returns true.
 * Sleeping *after* each cycle completes prevents overlapping runs without a separate lock.
 */
export async function runWatch({
  config,
  dryRun = false,
  intervalSec = DEFAULT_WATCH_INTERVAL_SEC,
  poll = runPoll,
  getAuthEnv = createAuthEnvProvider(config.identity),
  sleep = sleepAbortable,
  isShuttingDown = () => false,
  signal = undefined,
  log = console.log,
  errorLog = console.error,
  now = () => Date.now(),
}) {
  let cycles = 0;
  while (!isShuttingDown()) {
    cycles += 1;
    const startedAt = now();
    let summary = { pollRepos: 0, authFailures: 0 };
    try {
      summary = await poll({
        config,
        dryRun,
        getAuthEnv,
        log,
        errorLog,
        isShuttingDown,
      });
    } catch (err) {
      errorLog(`[${new Date(now()).toISOString()}] poll cycle #${cycles} failed (${err.message})`);
    }

    const elapsedSec = ((now() - startedAt) / 1000).toFixed(1);
    if (isShuttingDown()) {
      log(`[${new Date(now()).toISOString()}] poll cycle #${cycles} finished in ${elapsedSec}s; shutting down.`);
      break;
    }

    log(
      `[${new Date(now()).toISOString()}] poll cycle #${cycles} finished in ${elapsedSec}s ` +
      `(repos=${summary.pollRepos}, authErrors=${summary.authFailures}); next in ${intervalSec}s`
    );
    await sleep(intervalSec * 1000, signal);
  }
  return { cycles };
}

async function main() {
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

  let config;
  try {
    config = loadConfig(opts.configPath);
  } catch (err) {
    console.error(`Invalid config (${opts.configPath}): ${err.message}`);
    process.exit(2);
  }

  let shuttingDown = false;
  const ac = new AbortController();
  const markShutdown = (sig) => {
    if (!shuttingDown && opts.watch) {
      console.log(`Received ${sig}, shutting down...`);
    }
    shuttingDown = true;
    ac.abort();
  };
  process.on('SIGINT', markShutdown);
  process.on('SIGTERM', markShutdown);

  try {
    if (opts.watch) {
      console.log(
        `Watching configured poll repos every ${opts.intervalSec}s` +
        `${opts.dryRun ? ' (dry-run: .result.json is not written, so eligible PRs repeat each cycle)' : ''}`
      );
      await runWatch({
        config,
        dryRun: opts.dryRun,
        intervalSec: opts.intervalSec,
        isShuttingDown: () => shuttingDown,
        signal: ac.signal,
      });
      return;
    }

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
