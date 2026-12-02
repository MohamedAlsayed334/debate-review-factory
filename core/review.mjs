import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveRepo } from './config.mjs';
import { checkEligible } from './eligibility.mjs';
import { runReview } from './runner.mjs';
import { claim, countToday, readResult, release, writeResult } from './state.mjs';
import { decideStatus, postTooLargeComment, setStatus, summarizeReview } from './status.mjs';

const execFileAsync = promisify(execFile);

const PR_FIELDS = 'number,url,headRefOid,isDraft,isCrossRepository,author,changedFiles,state';

async function fetchPR(repo, prNumber, env) {
  const { stdout } = await execFileAsync(
    'gh',
    ['pr', 'view', String(prNumber), '--repo', repo, '--json', PR_FIELDS],
    { env }
  );
  return JSON.parse(stdout);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTriggerAllowed(configured, source) {
  if (configured === 'both') return source === 'poll' || source === 'ci';
  return configured === source;
}

function repoSlug(repo) {
  return repo.replace(/\//g, '__');
}

function safeReadRunJson(outDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Evaluate a single PR and run `review-pr.mjs` if eligible, claiming its head SHA atomically.
 * Shared by both `poll.mjs` and `ci-run.mjs`.
 */
export async function reviewIfEligible({
  config,
  repo,
  prNumber,
  source,
  dryRun = false,
  log = console.log,
  sleep = defaultSleep,
  watchIntervalMs = 30_000,
  authEnv = null,
}) {
  const repoCfg = resolveRepo(config, repo);
  if (!repoCfg) {
    log(`${repo}#${prNumber}: unconfigured repo, skipping`);
    return { outcome: 'unconfigured' };
  }

  if (!isTriggerAllowed(repoCfg.trigger, source)) {
    return { outcome: 'trigger-mismatch' };
  }

  const ghEnv = authEnv ? { ...process.env, ...authEnv } : process.env;
  const canonicalRepo = repoCfg.repo;
  const identityMode = repoCfg.identity.mode;

  let pr = await fetchPR(canonicalRepo, prNumber, ghEnv);
  if (pr.state !== 'OPEN') {
    return { outcome: 'closed' };
  }

  // Debounce loop: wait for quiet period after pushes before claiming.
  if (!dryRun && repoCfg.limits.debounceSec > 0) {
    for (let i = 0; i < 5; i += 1) {
      const prevSha = pr.headRefOid;
      await sleep(repoCfg.limits.debounceSec * 1000);
      pr = await fetchPR(canonicalRepo, prNumber, ghEnv);
      if (pr.state !== 'OPEN') return { outcome: 'closed' };
      if (pr.headRefOid === prevSha) break;
    }
  }

  const headSha = pr.headRefOid;
  const existing = readResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha);
  if (
    existing?.status === 'done'
    || existing?.status === 'skipped'
    || (existing?.status === 'failed' && (existing.attempts ?? 0) >= repoCfg.limits.maxAttempts)
  ) {
    return { outcome: 'already-handled' };
  }

  const elig = checkEligible(pr, repoCfg);
  if (!elig.ok) {
    const startedAt = new Date().toISOString();
    if (!dryRun) {
      writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
        status: 'skipped',
        attempts: 0,
        reason: elig.reason,
        startedAt,
      });
      if (elig.reason === 'too-large') {
        const decision = decideStatus({
          outcome: 'too-large',
          onFindings: repoCfg.profile.onFindings,
          onTooLarge: repoCfg.onTooLarge,
          identityMode,
          changedFiles: pr.changedFiles ?? 0,
        });
        await setStatus({ repo: canonicalRepo, sha: headSha, decision, identityMode, env: ghEnv, log });
        if (repoCfg.commentOnTooLarge) {
          await postTooLargeComment({
            repo: canonicalRepo,
            prNumber,
            sha: headSha,
            changedFiles: pr.changedFiles ?? 0,
            maxChangedFiles: repoCfg.limits.maxChangedFiles,
            env: ghEnv,
            log,
          });
        }
      }
    }
    log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: skipped (${elig.reason})`);
    return { outcome: 'skipped', reason: elig.reason };
  }

  // Check daily limit before taking a claim (avoids off-by-one from our own active claim).
  if (!dryRun && countToday(repoCfg.stateDir, canonicalRepo) >= repoCfg.limits.dailyLimit) {
    log(`${canonicalRepo}#${prNumber}: daily limit (${repoCfg.limits.dailyLimit}) reached`);
    return { outcome: 'daily-limit' };
  }

  const startedAt = new Date().toISOString();
  if (!claim(repoCfg.stateDir, canonicalRepo, prNumber, headSha, source)) {
    return { outcome: 'claimed-elsewhere' };
  }

  const prevAttempts = existing?.status === 'failed' ? (existing.attempts ?? 0) : 0;
  let activeCancel = null;
  let superseded = false;
  let shuttingDown = false;

  const onSignal = () => {
    shuttingDown = true;
    if (activeCancel) activeCancel();
    release(repoCfg.stateDir, canonicalRepo, prNumber, headSha);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let watchTimer = null;
  try {
    if (!dryRun) {
      await setStatus({
        repo: canonicalRepo,
        sha: headSha,
        decision: decideStatus({ outcome: 'pending', identityMode }),
        identityMode,
        env: ghEnv,
        log,
      });
    }

    const outDir = path.join(repoCfg.stateDir, repoSlug(canonicalRepo), String(prNumber), `${headSha}.run`);
    const childEnv = { ...repoCfg.profile.env, ...(authEnv ?? {}) };

    const { promise, cancel } = runReview({
      script: repoCfg.reviewScript,
      prUrl: pr.url,
      mainLane: repoCfg.profile.mainLane,
      debateLane: repoCfg.profile.debateLane,
      env: childEnv,
      dryRun,
      outDir,
      timeoutSec: repoCfg.limits.reviewTimeoutSec,
    });
    activeCancel = cancel;

    if (!dryRun && watchIntervalMs > 0) {
      let checkingHead = false;
      watchTimer = setInterval(async () => {
        if (checkingHead || superseded || shuttingDown) return;
        checkingHead = true;
        try {
          const latest = await fetchPR(canonicalRepo, prNumber, ghEnv);
          if (latest.headRefOid && latest.headRefOid !== headSha) {
            superseded = true;
            cancel();
          }
        } catch {
          // transient gh error during mid-run poll; ignore
        } finally {
          checkingHead = false;
        }
      }, watchIntervalMs);
      watchTimer.unref();
    }

    const runRes = await promise;
    if (watchTimer) clearInterval(watchTimer);

    if (shuttingDown) {
      return { outcome: 'interrupted' };
    }

    if (superseded) {
      writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
        status: 'superseded',
        attempts: prevAttempts,
        reason: 'head-changed',
        startedAt,
      });
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: superseded by new commit`);
      return { outcome: 'superseded' };
    }

    if (dryRun) {
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: dry-run finished (exit ${runRes.exitCode})`);
      return {
        outcome: runRes.exitCode === 0 ? 'dry-run-ok' : 'dry-run-failed',
        exitCode: runRes.exitCode,
        stdoutTail: runRes.stdoutTail,
        stderrTail: runRes.stderrTail,
      };
    }

    if (runRes.exitCode === 0) {
      const runJson = safeReadRunJson(outDir);
      let counts;
      try {
        counts = summarizeReview(runJson);
      } catch (err) {
        const attempts = prevAttempts + 1;
        writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
          status: 'failed',
          attempts,
          reason: `invalid-run-json: ${err.message}`,
          startedAt,
        });
        await setStatus({
          repo: canonicalRepo,
          sha: headSha,
          decision: decideStatus({ outcome: 'failed', identityMode }),
          identityMode,
          env: ghEnv,
          log,
        });
        return { outcome: 'failed', reason: 'invalid-run-json', attempts };
      }

      writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
        status: 'done',
        attempts: prevAttempts + 1,
        reason: 'reviewed',
        counts,
        startedAt,
      });
      await setStatus({
        repo: canonicalRepo,
        sha: headSha,
        decision: decideStatus({
          outcome: 'done',
          counts,
          onFindings: repoCfg.profile.onFindings,
          identityMode,
        }),
        identityMode,
        env: ghEnv,
        log,
      });
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: done (P0=${counts.p0} P1=${counts.p1} P2=${counts.p2})`);
      return { outcome: 'done', counts };
    }

    if (runRes.exitCode === 3) {
      writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
        status: 'done',
        attempts: prevAttempts + 1,
        reason: 'already-reviewed',
        startedAt,
      });
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: already reviewed`);
      return { outcome: 'done', reason: 'already-reviewed' };
    }

    const attempts = prevAttempts + 1;
    const reason = runRes.timedOut ? 'timeout' : `exit-${runRes.exitCode}`;
    writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, {
      status: 'failed',
      attempts,
      reason,
      stderrTail: runRes.stderrTail,
      startedAt,
    });
    if (attempts >= repoCfg.limits.maxAttempts) {
      await setStatus({
        repo: canonicalRepo,
        sha: headSha,
        decision: decideStatus({ outcome: 'failed', identityMode }),
        identityMode,
        env: ghEnv,
        log,
      });
    }
    log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: failed (${reason}, attempt ${attempts}/${repoCfg.limits.maxAttempts})`);
    return { outcome: 'failed', reason, attempts };
  } finally {
    if (watchTimer) clearInterval(watchTimer);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    release(repoCfg.stateDir, canonicalRepo, prNumber, headSha);
  }
}
