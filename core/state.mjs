import fs from 'node:fs';
import path from 'node:path';

function repoSlug(repo) {
  return repo.replace(/\//g, '__');
}

function shaDir(stateDir, repo, pr) {
  return path.join(stateDir, repoSlug(repo), String(pr));
}

function claimPath(stateDir, repo, pr, sha) {
  return path.join(shaDir(stateDir, repo, pr), `${sha}.claim`);
}

function resultPath(stateDir, repo, pr, sha) {
  return path.join(shaDir(stateDir, repo, pr), `${sha}.result.json`);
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

function writeClaimExclusive(file, payload) {
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(payload, null, 2));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically claim (repo, pr, sha) using exclusive file creation (`wx`).
 * Reclaims stale claims left behind by a dead process when no result exists.
 */
export function claim(stateDir, repo, pr, sha, source) {
  const dir = shaDir(stateDir, repo, pr);
  fs.mkdirSync(dir, { recursive: true });
  const file = claimPath(stateDir, repo, pr, sha);
  const payload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    source,
  };

  try {
    writeClaimExclusive(file, payload);
    return true;
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }

  if (fs.existsSync(resultPath(stateDir, repo, pr, sha))) {
    return false;
  }

  let stale = false;
  try {
    const existing = JSON.parse(fs.readFileSync(file, 'utf8'));
    stale = !isPidAlive(existing?.pid);
  } catch {
    stale = true;
  }

  if (!stale) return false;

  try {
    fs.unlinkSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') return false;
  }

  try {
    writeClaimExclusive(file, payload);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

/** Remove an active claim file if present. */
export function release(stateDir, repo, pr, sha) {
  try {
    fs.unlinkSync(claimPath(stateDir, repo, pr, sha));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

/** Read result JSON for (repo, pr, sha), or null if none exists. */
export function readResult(stateDir, repo, pr, sha) {
  try {
    return JSON.parse(fs.readFileSync(resultPath(stateDir, repo, pr, sha), 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** Write result JSON atomically via temp file + rename. */
export function writeResult(stateDir, repo, pr, sha, result) {
  const dir = shaDir(stateDir, repo, pr);
  fs.mkdirSync(dir, { recursive: true });
  const file = resultPath(stateDir, repo, pr, sha);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  const payload = {
    ...result,
    finishedAt: result.finishedAt ?? new Date().toISOString(),
  };
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2));
  fs.renameSync(tmp, file);
}

/** Count reviews for `repo` started today (UTC), excluding skipped/superseded. */
export function countToday(stateDir, repo, now = new Date()) {
  const repoRoot = path.join(stateDir, repoSlug(repo));
  if (!fs.existsSync(repoRoot)) return 0;

  const todayPrefix = now.toISOString().slice(0, 10);
  let count = 0;

  for (const prEntry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
    if (!prEntry.isDirectory()) continue;
    const prDir = path.join(repoRoot, prEntry.name);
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
      if (clm && typeof clm.startedAt === 'string' && clm.startedAt.startsWith(todayPrefix)) {
        count += 1;
      }
    }
  }

  return count;
}
