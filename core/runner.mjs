import { spawn } from 'node:child_process';

const TAIL_LIMIT = 2000;

function appendTail(current, chunk) {
  const combined = current + chunk.toString('utf8');
  return combined.length > TAIL_LIMIT ? combined.slice(-TAIL_LIMIT) : combined;
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Spawn `review-pr.mjs` in its own process group so stale runs can be cancelled cleanly.
 * Uses `process.execPath` so systemd/nvm environments always launch the right Node binary.
 * Returns `{ promise, cancel }`.
 */
export function runReview({
  script,
  prUrl,
  mainLane,
  debateLane,
  minConfidence = undefined,
  contested = undefined,
  env = {},
  dryRun = false,
  outDir = null,
  stageTimeoutSec = 1800,
  timeoutSec = 5400,
}) {
  if (!script) {
    throw new Error('reviewScript path is not configured or installed (run `npm run bootstrap`)');
  }

  const args = [
    script,
    prUrl,
    '--main-lane',
    mainLane,
    '--debate-lane',
    debateLane,
    '--timeout',
    `${stageTimeoutSec}s`,
  ];
  if (contested) args.push('--contested', contested);
  if (minConfidence !== undefined) args.push('--min-confidence', String(minConfidence));
  if (outDir) args.push('--out-dir', outDir);
  if (dryRun) args.push('--dry-run');

  const childEnv = { ...process.env, ...env };
  delete childEnv.FACTORY_CONFIG;

  const child = spawn(process.execPath, args, {
    detached: true,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdoutTail = '';
  let stderrTail = '';
  let finished = false;
  let timedOut = false;
  let cancelTimer = null;

  child.stdout?.on('data', (chunk) => {
    stdoutTail = appendTail(stdoutTail, chunk);
  });
  child.stderr?.on('data', (chunk) => {
    stderrTail = appendTail(stderrTail, chunk);
  });

  function cancel() {
    if (finished || !child.pid) return;
    killGroup(child.pid, 'SIGTERM');
    if (!cancelTimer) {
      cancelTimer = setTimeout(() => {
        if (!finished && child.pid) killGroup(child.pid, 'SIGKILL');
      }, 10_000);
      cancelTimer.unref();
    }
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    cancel();
  }, timeoutSec * 1000);
  timeoutHandle.unref();

  const promise = new Promise((resolve) => {
    child.on('error', (err) => {
      finished = true;
      clearTimeout(timeoutHandle);
      if (cancelTimer) clearTimeout(cancelTimer);
      resolve({
        exitCode: 1,
        signal: null,
        timedOut,
        stdoutTail,
        stderrTail: appendTail(stderrTail, `\n${err.message}`),
      });
    });

    child.on('close', (code, signal) => {
      finished = true;
      clearTimeout(timeoutHandle);
      if (cancelTimer) clearTimeout(cancelTimer);
      resolve({
        exitCode: code ?? (timedOut ? 124 : 1),
        signal,
        timedOut,
        stdoutTail,
        stderrTail,
      });
    });
  });

  return { promise, cancel };
}
