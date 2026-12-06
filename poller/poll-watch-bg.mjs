#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PID_FILE = path.resolve('state', 'poll-watch.pid');
const DEFAULT_LOG_FILE = path.resolve('poller.log');

const HELP = `poll-watch-bg.mjs — manage a detached background \`poll --watch\` process

Usage:
  node poller/poll-watch-bg.mjs [start|status|stop] [options]

Commands:
  start                Start detached \`poll.mjs --watch\` (default)
  status               Check whether the background watcher is running
  stop                 Stop the background watcher (SIGTERM) and remove pidfile

Options:
  --pid-file <path>    PID file path (default: ./state/poll-watch.pid)
  --log-file <path>    Log file path (default: ./poller.log)
  --config <path>      Forwarded to poll.mjs --config
  --interval <sec>     Forwarded to poll.mjs --interval
  --dry-run            Forwarded to poll.mjs --dry-run
  -h, --help           Show this help
`;

export function parseBgArgs(argv) {
  let action = 'start';
  const rest = [...argv];
  if (rest[0] && !rest[0].startsWith('-')) {
    action = rest.shift();
  }
  if (!['start', 'status', 'stop'].includes(action)) {
    throw new Error(`unknown command "${action}" (expected start, status, or stop)`);
  }

  const opts = {
    action,
    pidFile: DEFAULT_PID_FILE,
    logFile: DEFAULT_LOG_FILE,
    forwardArgs: [],
    help: false,
  };

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--pid-file') {
      if (i + 1 >= rest.length) throw new Error('missing value for --pid-file');
      opts.pidFile = path.resolve(rest[++i]);
    } else if (arg === '--log-file') {
      if (i + 1 >= rest.length) throw new Error('missing value for --log-file');
      opts.logFile = path.resolve(rest[++i]);
    } else if (arg === '--config' || arg === '--interval') {
      if (i + 1 >= rest.length) throw new Error(`missing value for ${arg}`);
      opts.forwardArgs.push(arg, rest[++i]);
    } else if (arg === '--dry-run') {
      opts.forwardArgs.push(arg);
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readPidFile(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  const raw = fs.readFileSync(pidFile, 'utf8').trim();
  const pid = Number(raw);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function startBackgroundWatch({
  pidFile = DEFAULT_PID_FILE,
  logFile = DEFAULT_LOG_FILE,
  forwardArgs = [],
  pollScript = path.join(__dirname, 'poll.mjs'),
} = {}) {
  const existingPid = readPidFile(pidFile);
  if (existingPid && isPidAlive(existingPid)) {
    return { status: 'already-running', pid: existingPid, pidFile, logFile };
  }

  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logFd = fs.openSync(logFile, 'a');

  let child;
  try {
    child = spawn(process.execPath, [pollScript, '--watch', ...forwardArgs], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.unref();
  } finally {
    fs.closeSync(logFd);
  }

  fs.writeFileSync(pidFile, `${child.pid}\n`, 'utf8');
  return { status: 'started', pid: child.pid, pidFile, logFile };
}

export function statusBackgroundWatch({ pidFile = DEFAULT_PID_FILE } = {}) {
  const pid = readPidFile(pidFile);
  if (!pid) return { running: false, pid: null, stale: false };
  if (isPidAlive(pid)) return { running: true, pid, stale: false };
  return { running: false, pid, stale: true };
}

export async function stopBackgroundWatch({ pidFile = DEFAULT_PID_FILE, waitMs = 3000 } = {}) {
  const pid = readPidFile(pidFile);
  if (!pid) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
    return { status: 'not-running', pid: null };
  }

  if (!isPidAlive(pid)) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
    return { status: 'stale-removed', pid };
  }

  process.kill(pid, 'SIGTERM');
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 50));
  }

  const stillAlive = isPidAlive(pid);
  if (!stillAlive) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }
  return { status: stillAlive ? 'signaled' : 'stopped', pid };
}

async function main() {
  let opts;
  try {
    opts = parseBgArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  if (opts.action === 'start') {
    const res = startBackgroundWatch(opts);
    if (res.status === 'already-running') {
      console.log(`Background watcher already running (PID ${res.pid}, pidfile ${res.pidFile})`);
      return;
    }
    console.log(`Started background watcher (PID ${res.pid})`);
    console.log(`  Log: ${res.logFile}`);
    console.log(`  PID: ${res.pidFile}`);
    console.log('  Status: npm run poll:watch:status');
    console.log('  Stop  : npm run poll:watch:stop');
    return;
  }

  if (opts.action === 'status') {
    const res = statusBackgroundWatch(opts);
    if (res.running) {
      console.log(`Background watcher is running (PID ${res.pid})`);
      return;
    }
    console.log(res.stale ? `Background watcher is not running (stale pidfile for PID ${res.pid})` : 'Background watcher is not running');
    process.exit(1);
  }

  if (opts.action === 'stop') {
    const res = await stopBackgroundWatch(opts);
    if (res.status === 'not-running') {
      console.log('Background watcher is not running');
    } else if (res.status === 'stale-removed') {
      console.log(`Removed stale pidfile for PID ${res.pid}`);
    } else if (res.status === 'stopped') {
      console.log(`Stopped background watcher (PID ${res.pid})`);
    } else {
      console.log(`Sent SIGTERM to PID ${res.pid} (still shutting down)`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
