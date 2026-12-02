import { spawn } from 'node:child_process';

const TRANSIENT_GH_ERROR_RE = /TLS handshake timeout|i\/o timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN|connection reset by peer|HTTP 50[234]|(?<![\w/#])50[234](?!\w)|50[234] (?:Bad Gateway|Service Unavailable|Gateway Timeout)/i;
const NON_TRANSIENT_GH_ERROR_RE = /\bHTTP\s+(?:401|403|404|422)\b/i;

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Return true only for intermittent network and GitHub 5xx failures. Auth/permission, missing
 * resource, validation errors, and the `gh` binary itself being missing are never retried.
 */
export function isTransientGhError(err) {
  if (!err) return false;

  if (err.code === 'ENOENT' || err.code === 127 || err.exitCode === 127) return false;

  const numericCode = typeof err.code === 'number' ? err.code : null;
  if (numericCode === 401 || numericCode === 403 || numericCode === 404 || numericCode === 422) return false;

  const text = [err.code, err.message, err.stderr, err.stdout]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join('\n');
  if (text) {
    if (/\bENOENT\b/.test(text)) return false;
    if (NON_TRANSIENT_GH_ERROR_RE.test(text)) return false;
  }

  if (numericCode === 502 || numericCode === 503 || numericCode === 504) return true;
  if (!text) return false;

  return TRANSIENT_GH_ERROR_RE.test(text);
}

function runGhOnce(args, { env, input, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn('gh', args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.stdin?.on('error', () => {});

    child.on('error', (err) => settle(reject, err));
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code === 0) {
        settle(resolve, { stdout, stderr });
        return;
      }
      const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
      const err = new Error(`gh ${args.join(' ')} exited ${code ?? signal}${detail}`);
      err.code = code;
      err.exitCode = code;
      err.signal = signal;
      err.stdout = stdout;
      err.stderr = stderr;
      settle(reject, err);
    });

    if (input != null) child.stdin?.end(input);
    else child.stdin?.end();

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // best effort: the process may already have exited
        }
        const err = new Error(`gh ${args.join(' ')} timed out after ${timeoutMs}ms (ETIMEDOUT)`);
        err.code = 'ETIMEDOUT';
        err.stdout = stdout;
        err.stderr = stderr;
        settle(reject, err);
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

/**
 * Run the `gh` CLI without a shell, optionally feeding stdin, and retry transient network/5xx
 * failures with exponential backoff. Returns `{ stdout, stderr }` on success.
 */
export async function runGh(
  args,
  {
    env = process.env,
    input = null,
    timeoutMs = 30_000,
    maxAttempts = 3,
    baseDelayMs = 500,
    sleep = defaultSleep,
  } = {}
) {
  const attempts = Math.max(1, Math.floor(maxAttempts));
  let lastErr;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await runGhOnce(args, { env, input, timeoutMs });
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientGhError(err)) throw err;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }

  throw lastErr;
}
