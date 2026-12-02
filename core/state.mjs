import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SAFE_SEGMENT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;
const IN_FLIGHT_GRACE_MS = 5000;

function parseRepoParts(repo) {
  const parts = String(repo).split('/');
  if (parts.length !== 2 || !SAFE_SEGMENT_RE.test(parts[0]) || !SAFE_SEGMENT_RE.test(parts[1])) {
    throw new Error(`Unsafe repo name for state path: ${repo}`);
  }
  return [parts[0].toLowerCase(), parts[1].toLowerCase()];
}

function repoRootDir(stateDir, repo) {
  const [owner, name] = parseRepoParts(repo);
  return path.join(stateDir, owner, name);
}

/** Return the per-PR directory path under `<stateDir>/<owner>/<repo>/<pr>`. */
export function prStateDir(stateDir, repo, pr) {
  return path.join(repoRootDir(stateDir, repo), String(pr));
}

function claimPath(stateDir, repo, pr, sha) {
  return path.join(prStateDir(stateDir, repo, pr), `${sha}.claim`);
}

function resultPath(stateDir, repo, pr, sha) {
  return path.join(prStateDir(stateDir, repo, pr), `${sha}.result.json`);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function publishClaimAtomically(file, payload) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.claim.tmp.${process.pid}.${crypto.randomUUID()}`);
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    if (err.code === 'EXDEV' || err.code === 'EPERM') {
      const fd = fs.openSync(file, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
      } finally {
        fs.closeSync(fd);
      }
      return true;
    }
    throw err;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore temp cleanup errors
    }
  }
}

function isResultBlockingClaim(stateDir, repo, pr, sha, maxAttempts) {
  const existing = readResult(stateDir, repo, pr, sha);
  if (!existing) return false;
  if (existing.status === 'done' || existing.status === 'skipped' || existing.status === 'superseded') {
    return true;
  }
  if (existing.status === 'failed' && (existing.attempts ?? 0) >= maxAttempts) {
    return true;
  }
  return false;
}

function isClaimStale(file) {
  let raw;
  let stat;
  try {
    stat = fs.statSync(file);
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT';
  }

  if (!raw.trim()) {
    return Date.now() - stat.mtimeMs > IN_FLIGHT_GRACE_MS;
  }

  try {
    const existing = JSON.parse(raw);
    return !isPidAlive(existing?.pid);
  } catch {
    return Date.now() - stat.mtimeMs > IN_FLIGHT_GRACE_MS;
  }
}

/**
 * Atomically claim `(repo, pr, sha)`. Returns `{ token, startedAt }` or `null`.
 * Reclaims stale claims (dead PID) unless a terminal result already exists.
 */
export function claim(stateDir, repo, pr, sha, source, maxAttempts = 3) {
  const dir = prStateDir(stateDir, repo, pr);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = claimPath(stateDir, repo, pr, sha);
  const token = crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const payload = { pid: process.pid, startedAt, source, token };

  if (publishClaimAtomically(file, payload)) {
    return { token, startedAt };
  }

  if (isResultBlockingClaim(stateDir, repo, pr, sha, maxAttempts)) {
    return null;
  }

  if (!isClaimStale(file)) {
    return null;
  }

  // Atomically rename the stale claim away so two reclaimers cannot unlink each other's new claim.
  const staleTombstone = `${file}.stale.${token}`;
  try {
    fs.renameSync(file, staleTombstone);
  } catch {
    return null;
  }
  try {
    fs.unlinkSync(staleTombstone);
  } catch {
    // ignore
  }

  if (publishClaimAtomically(file, payload)) {
    return { token, startedAt };
  }
  return null;
}

/** Remove an active claim only if owned by `token`. Never throws. */
export function release(stateDir, repo, pr, sha, token, log = console.error) {
  const file = claimPath(stateDir, repo, pr, sha);
  try {
    if (token) {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (current?.token !== token) return;
    }
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      log(`state release error for ${repo}#${pr}@${sha.slice(0, 7)}: ${err.message}`);
    }
  }
}

/** Read result JSON for `(repo, pr, sha)`. Quarantines corrupt files and returns `null`. */
export function readResult(stateDir, repo, pr, sha, log = console.error) {
  const file = resultPath(stateDir, repo, pr, sha);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    if (err instanceof SyntaxError) {
      try {
        fs.renameSync(file, `${file}.corrupt.${Date.now()}`);
      } catch {
        // ignore quarantine error
      }
      log(`quarantined corrupt result JSON at ${file}`);
      return null;
    }
    throw err;
  }
}

/** Write result JSON atomically via temp file + rename with restrictive permissions. */
export function writeResult(stateDir, repo, pr, sha, result) {
  const dir = prStateDir(stateDir, repo, pr);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = resultPath(stateDir, repo, pr, sha);
  const tmp = `${file}.tmp.${process.pid}.${crypto.randomUUID()}`;
  const payload = {
    ...result,
    finishedAt: result.finishedAt ?? new Date().toISOString(),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Count reviews for `repo` started today (UTC), excluding skipped/superseded and dead claims. */
export function countToday(stateDir, repo, now = new Date()) {
  const root = repoRootDir(stateDir, repo);
  if (!fs.existsSync(root)) return 0;

  const todayPrefix = now.toISOString().slice(0, 10);
  let count = 0;

  for (const prEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!prEntry.isDirectory()) continue;
    const prDir = path.join(root, prEntry.name);
    const files = fs.readdirSync(prDir);

    const resultsBySha = new Map();
    const claimsBySha = new Map();

    for (const name of files) {
      if (name.endsWith('.result.json')) {
        const sha = name.slice(0, -'.result.json'.length);
        try {
          resultsBySha.set(sha, JSON.parse(fs.readFileSync(path.join(prDir, name), 'utf8')));
        } catch {
          // ignore malformed result
        }
      } else if (name.endsWith('.claim')) {
        const sha = name.slice(0, -'.claim'.length);
        try {
          claimsBySha.set(sha, JSON.parse(fs.readFileSync(path.join(prDir, name), 'utf8')));
        } catch {
          // ignore malformed claim
        }
      }
    }

    const allShas = new Set([...resultsBySha.keys(), ...claimsBySha.keys()]);
    for (const sha of allShas) {
      const res = resultsBySha.get(sha);
      if (res) {
        if (res.status === 'skipped' || res.status === 'superseded') continue;
        const ts = res.startedAt || res.finishedAt;
        if (typeof ts === 'string' && ts.startsWith(todayPrefix)) {
          count += 1;
        }
        continue;
      }
      const clm = claimsBySha.get(sha);
      if (clm && isPidAlive(clm.pid) && typeof clm.startedAt === 'string' && clm.startedAt.startsWith(todayPrefix)) {
        count += 1;
      }
    }
  }

  return count;
}
