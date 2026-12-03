import fs from 'node:fs';
import path from 'node:path';
import { resolveRepo } from './config.mjs';
import { checkEligible } from './eligibility.mjs';
import { runGh } from './gh.mjs';
import { runReview } from './runner.mjs';
import { postHostedReview, runSandboxReview } from './sandbox.mjs';
import { claim, countToday, prStateDir, readResult, release, writeResult } from './state.mjs';
import { decideStatus, postTooLargeComment, setStatus, summarizeReview } from './status.mjs';

const GH_TIMEOUT_MS = 30_000;
const PR_FIELDS = 'number,url,headRefOid,baseRefOid,isDraft,isCrossRepository,author,changedFiles,state';

async function fetchPR(repo, prNumber, env) {
  const { stdout } = await runGh(
    ['pr', 'view', String(prNumber), '--repo', repo, '--json', PR_FIELDS],
    { env, timeoutMs: GH_TIMEOUT_MS }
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

function assertValidReviewScript(script) {
  if (!script) {
    throw new Error('reviewScript is not configured or installed (run `npm run bootstrap`)');
  }
  let stat;
  try {
    stat = fs.statSync(script);
  } catch (err) {
    throw new Error(`reviewScript not found at ${script}: ${err.message}`);
  }
  if (!stat.isFile()) {
    throw new Error(`reviewScript path is not a file: ${script}`);
  }
}

function safeReadRunJson(outDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(outDir, 'run.json'), 'utf8'));
  } catch {
    return null;
  }
}

function buildDecisionFromStored({ existing, repoCfg }) {
  const identityMode = repoCfg.identity.mode;
  if (existing.status === 'done' && existing.reason === 'already-reviewed') {
    return decideStatus({ outcome: 'already-reviewed', identityMode });
  }
  if (existing.status === 'done') {
    return decideStatus({
      outcome: 'done',
      counts: existing.counts,
      onFindings: repoCfg.profile.onFindings,
      identityMode,
    });
  }
  if (existing.status === 'skipped' && existing.reason === 'too-large') {
    return decideStatus({
      outcome: 'too-large',
      onFindings: repoCfg.profile.onFindings,
      onTooLarge: repoCfg.onTooLarge,
      identityMode,
      changedFiles: existing.changedFiles ?? 0,
    });
  }
  if (existing.status === 'failed' && (existing.attempts ?? 0) >= repoCfg.limits.maxAttempts) {
    return decideStatus({ outcome: 'failed', identityMode });
  }
  return null;
}

async function resolveGhEnv(getAuthEnv, staticAuthEnv) {
  const fresh = getAuthEnv ? await getAuthEnv() : staticAuthEnv;
  return fresh ? { ...process.env, ...fresh } : process.env;
}

async function reconcileOutbox({ existing, repoCfg, canonicalRepo, prNumber, headSha, ghEnv, log }) {
  if (!existing) return;
  let updated = { ...existing };
  let changed = false;

  if (updated.statusPosted === false) {
    const decision = buildDecisionFromStored({ existing: updated, repoCfg });
    if (decision) {
      const res = await setStatus({
        repo: canonicalRepo,
        sha: headSha,
        decision,
        identityMode: repoCfg.identity.mode,
        checkRunId: updated.checkRunId ?? null,
        env: ghEnv,
        log,
      });
      if (res.checkRunId) {
        updated.checkRunId = res.checkRunId;
        changed = true;
      }
      if (res.ok) {
        updated.statusPosted = true;
        changed = true;
      }
    }
  }

  if (updated.status === 'skipped' && updated.reason === 'too-large' && updated.commentPosted === false && repoCfg.commentOnTooLarge) {
    const ok = await postTooLargeComment({
      repo: canonicalRepo,
      prNumber,
      changedFiles: updated.changedFiles ?? 0,
      maxChangedFiles: repoCfg.limits.maxChangedFiles,
      env: ghEnv,
      log,
    });
    if (ok) {
      updated.commentPosted = true;
      changed = true;
    }
  }

  if (changed) {
    writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, updated);
  }
}

async function handleTooLarge({ pr, repoCfg, canonicalRepo, prNumber, headSha, dryRun, existing, ghEnv, log }) {
  if (dryRun) {
    log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: skipped (too-large)`);
    return { outcome: 'skipped', reason: 'too-large' };
  }

  if (existing?.status === 'skipped' && existing.reason === 'too-large') {
    await reconcileOutbox({ existing, repoCfg, canonicalRepo, prNumber, headSha, ghEnv, log });
    return { outcome: 'already-handled' };
  }

  const record = {
    status: 'skipped',
    attempts: 0,
    reason: 'too-large',
    changedFiles: pr.changedFiles ?? 0,
    startedAt: new Date().toISOString(),
    statusPosted: false,
    commentPosted: !repoCfg.commentOnTooLarge,
    checkRunId: existing?.checkRunId ?? null,
  };
  writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, record);

  const decision = decideStatus({
    outcome: 'too-large',
    onFindings: repoCfg.profile.onFindings,
    onTooLarge: repoCfg.onTooLarge,
    identityMode: repoCfg.identity.mode,
    changedFiles: pr.changedFiles ?? 0,
  });
  const statusRes = await setStatus({
    repo: canonicalRepo,
    sha: headSha,
    decision,
    identityMode: repoCfg.identity.mode,
    checkRunId: record.checkRunId,
    env: ghEnv,
    log,
  });
  if (statusRes.checkRunId) record.checkRunId = statusRes.checkRunId;
  if (statusRes.ok) record.statusPosted = true;

  if (repoCfg.commentOnTooLarge) {
    const commentOk = await postTooLargeComment({
      repo: canonicalRepo,
      prNumber,
      changedFiles: pr.changedFiles ?? 0,
      maxChangedFiles: repoCfg.limits.maxChangedFiles,
      env: ghEnv,
      log,
    });
    if (commentOk) record.commentPosted = true;
  }

  writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, record);
  log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: skipped (too-large)`);
  return { outcome: 'skipped', reason: 'too-large' };
}

async function preCheckPR({ pr, repoCfg, canonicalRepo, prNumber, dryRun, ghEnv, log }) {
  if (pr.state !== 'OPEN') {
    return { done: true, result: { outcome: 'closed' } };
  }

  const headSha = pr.headRefOid;
  const existing = readResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, log);

  if (
    existing?.status === 'done'
    || (existing?.status === 'failed' && (existing.attempts ?? 0) >= repoCfg.limits.maxAttempts)
  ) {
    if (!dryRun) {
      await reconcileOutbox({ existing, repoCfg, canonicalRepo, prNumber, headSha, ghEnv, log });
    }
    return { done: true, result: { outcome: 'already-handled' } };
  }

  const elig = checkEligible(pr, repoCfg);
  if (!elig.ok) {
    if (elig.reason === 'too-large') {
      const result = await handleTooLarge({ pr, repoCfg, canonicalRepo, prNumber, headSha, dryRun, existing, ghEnv, log });
      return { done: true, result };
    }
    log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: skipped (${elig.reason})`);
    return { done: true, result: { outcome: 'skipped', reason: elig.reason } };
  }

  if (!dryRun && countToday(repoCfg.stateDir, canonicalRepo) >= repoCfg.limits.dailyLimit) {
    log(`${canonicalRepo}#${prNumber}: daily limit (${repoCfg.limits.dailyLimit}) reached`);
    return { done: true, result: { outcome: 'daily-limit' } };
  }

  const prevAttempts = existing?.status === 'failed' ? (existing.attempts ?? 0) : 0;
  const prevCheckRunId = existing?.checkRunId ?? null;
  return { done: false, headSha, prevAttempts, prevCheckRunId };
}

async function debouncePR({ initialPr, canonicalRepo, prNumber, debounceSec, ghEnv, sleep }) {
  let pr = initialPr;
  if (debounceSec <= 0) return pr;

  for (let i = 0; i < 5; i += 1) {
    const prevSha = pr.headRefOid;
    await sleep(debounceSec * 1000);
    pr = await fetchPR(canonicalRepo, prNumber, ghEnv);
    if (pr.state !== 'OPEN' || pr.headRefOid === prevSha) break;
  }
  return pr;
}

async function publishWithOutbox({ stateDir, canonicalRepo, prNumber, headSha, record, decision, identityMode, checkRunId, ghEnv, log }) {
  const baseRecord = { ...record, checkRunId: checkRunId ?? record.checkRunId ?? null, statusPosted: false };
  writeResult(stateDir, canonicalRepo, prNumber, headSha, baseRecord);
  const statusRes = await setStatus({
    repo: canonicalRepo,
    sha: headSha,
    decision,
    identityMode,
    checkRunId: baseRecord.checkRunId,
    env: ghEnv,
    log,
  });
  if (statusRes.ok || statusRes.checkRunId) {
    writeResult(stateDir, canonicalRepo, prNumber, headSha, {
      ...baseRecord,
      checkRunId: statusRes.checkRunId ?? baseRecord.checkRunId,
      statusPosted: statusRes.ok,
    });
  }
}

async function markAlreadyReviewed({
  repoCfg,
  canonicalRepo,
  prNumber,
  headSha,
  prevAttempts,
  startedAt,
  checkRunId,
  ghEnv,
  log,
}) {
  await publishWithOutbox({
    stateDir: repoCfg.stateDir,
    canonicalRepo,
    prNumber,
    headSha,
    record: { status: 'done', attempts: prevAttempts + 1, reason: 'already-reviewed', startedAt },
    decision: decideStatus({ outcome: 'already-reviewed', identityMode: repoCfg.identity.mode }),
    identityMode: repoCfg.identity.mode,
    checkRunId,
    ghEnv,
    log,
  });
  log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: already reviewed`);
  return { outcome: 'done', reason: 'already-reviewed' };
}

async function recordRunFailure({
  repoCfg,
  canonicalRepo,
  prNumber,
  headSha,
  attempts,
  reason,
  stderrTail,
  startedAt,
  checkRunId,
  ghEnv,
  log,
}) {
  const record = {
    status: 'failed',
    attempts,
    reason,
    stderrTail,
    startedAt,
    checkRunId,
    statusPosted: attempts < repoCfg.limits.maxAttempts,
  };
  writeResult(repoCfg.stateDir, canonicalRepo, prNumber, headSha, record);

  if (attempts >= repoCfg.limits.maxAttempts) {
    await publishWithOutbox({
      stateDir: repoCfg.stateDir,
      canonicalRepo,
      prNumber,
      headSha,
      record,
      decision: decideStatus({ outcome: 'failed', identityMode: repoCfg.identity.mode }),
      identityMode: repoCfg.identity.mode,
      checkRunId,
      ghEnv,
      log,
    });
  }
  log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: failed (${reason}, attempt ${attempts}/${repoCfg.limits.maxAttempts})`);
  return { outcome: 'failed', reason, attempts };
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
  getAuthEnv = null,
}) {
  const repoCfg = resolveRepo(config, repo);
  if (!repoCfg) {
    log(`${repo}#${prNumber}: unconfigured repo, skipping`);
    return { outcome: 'unconfigured' };
  }

  if (!isTriggerAllowed(repoCfg.trigger, source)) {
    return { outcome: 'trigger-mismatch' };
  }

  const sandboxMode = repoCfg.sandbox?.mode ?? 'host';
  if (sandboxMode !== 'docker') assertValidReviewScript(repoCfg.reviewScript);

  const canonicalRepo = repoCfg.repo;
  const identityMode = repoCfg.identity.mode;
  let ghEnv = await resolveGhEnv(getAuthEnv, authEnv);

  let pr = await fetchPR(canonicalRepo, prNumber, ghEnv);
  let check = await preCheckPR({ pr, repoCfg, canonicalRepo, prNumber, dryRun, ghEnv, log });
  if (check.done) return check.result;

  if (!dryRun && repoCfg.limits.debounceSec > 0) {
    pr = await debouncePR({
      initialPr: pr,
      canonicalRepo,
      prNumber,
      debounceSec: repoCfg.limits.debounceSec,
      ghEnv,
      sleep,
    });
    ghEnv = await resolveGhEnv(getAuthEnv, authEnv);
    check = await preCheckPR({ pr, repoCfg, canonicalRepo, prNumber, dryRun, ghEnv, log });
    if (check.done) return check.result;
  }

  const { headSha, prevAttempts, prevCheckRunId } = check;
  const claimInfo = claim(repoCfg.stateDir, canonicalRepo, prNumber, headSha, source, repoCfg.limits.maxAttempts);
  if (!claimInfo) {
    return { outcome: 'claimed-elsewhere' };
  }

  const { token, startedAt } = claimInfo;
  let activeCancel = null;
  let superseded = false;
  let interrupted = false;
  let watchTimer = null;
  let checkRunId = prevCheckRunId;

  const onSignal = () => {
    interrupted = true;
    if (activeCancel) activeCancel();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    if (!dryRun) {
      const pendingRes = await setStatus({
        repo: canonicalRepo,
        sha: headSha,
        decision: decideStatus({ outcome: 'pending', identityMode }),
        identityMode,
        checkRunId,
        env: ghEnv,
        log,
      });
      if (pendingRes.checkRunId) checkRunId = pendingRes.checkRunId;
    }

    const outDir = path.join(prStateDir(repoCfg.stateDir, canonicalRepo, prNumber), `${headSha}.run`);
    const freshAuth = getAuthEnv ? await getAuthEnv() : authEnv;
    const childEnv = { ...repoCfg.profile.env, ...(freshAuth ?? {}) };

    const runner = sandboxMode === 'docker'
      ? runSandboxReview({
        repo: canonicalRepo,
        prNumber,
        headSha,
        baseSha: pr.baseRefOid ?? null,
        mainLane: repoCfg.profile.mainLane,
        debateLane: repoCfg.profile.debateLane,
        minConfidence: repoCfg.minConfidence,
        contested: repoCfg.contested,
        sandbox: repoCfg.sandbox,
        env: repoCfg.profile.env,
        ghEnv,
        outDir,
        stageTimeoutSec: repoCfg.limits.stageTimeoutSec,
        timeoutSec: repoCfg.limits.reviewTimeoutSec,
        log,
      })
      : runReview({
        script: repoCfg.reviewScript,
        prUrl: pr.url,
        mainLane: repoCfg.profile.mainLane,
        debateLane: repoCfg.profile.debateLane,
        minConfidence: repoCfg.minConfidence,
        contested: repoCfg.contested,
        env: childEnv,
        dryRun,
        outDir,
        stageTimeoutSec: repoCfg.limits.stageTimeoutSec,
        timeoutSec: repoCfg.limits.reviewTimeoutSec,
      });
    const { promise, cancel } = runner;
    activeCancel = cancel;

    if (!dryRun && watchIntervalMs > 0) {
      let checkingHead = false;
      watchTimer = setInterval(async () => {
        if (checkingHead || superseded || interrupted) return;
        checkingHead = true;
        try {
          const watchEnv = await resolveGhEnv(getAuthEnv, authEnv);
          const latest = await fetchPR(canonicalRepo, prNumber, watchEnv);
          if (latest.headRefOid !== headSha || latest.state !== 'OPEN' || latest.isDraft) {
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

    // Refresh auth env before publishing final GitHub status (long reviews can exceed 55m token TTL).
    ghEnv = await resolveGhEnv(getAuthEnv, authEnv);

    if (interrupted) {
      if (!dryRun) {
        await setStatus({
          repo: canonicalRepo,
          sha: headSha,
          decision: decideStatus({ outcome: 'interrupted', identityMode }),
          identityMode,
          checkRunId,
          env: ghEnv,
          log,
        });
      }
      return { outcome: 'interrupted' };
    }

    if (superseded) {
      await publishWithOutbox({
        stateDir: repoCfg.stateDir,
        canonicalRepo,
        prNumber,
        headSha,
        record: { status: 'superseded', attempts: prevAttempts, reason: 'head-changed', startedAt },
        decision: decideStatus({ outcome: 'superseded', identityMode }),
        identityMode,
        checkRunId,
        ghEnv,
        log,
      });
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: superseded`);
      return { outcome: 'superseded' };
    }

    if (dryRun) {
      if (sandboxMode === 'docker' && runRes.exitCode === 0) {
        const runJson = safeReadRunJson(outDir);
        const printed = runJson
          ? await postHostedReview({ repo: canonicalRepo, prNumber, runJson, ghEnv, dryRun: true, log })
          : { outcome: 'failed', error: 'sandboxed run did not write run.json' };
        if (printed.outcome === 'failed') log(`dry-run: ${printed.error}`);
      }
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
      if (runJson?.pr?.head && runJson.pr.head !== headSha) {
        await publishWithOutbox({
          stateDir: repoCfg.stateDir,
          canonicalRepo,
          prNumber,
          headSha,
          record: { status: 'superseded', attempts: prevAttempts, reason: 'head-mismatch', startedAt },
          decision: decideStatus({ outcome: 'superseded', identityMode }),
          identityMode,
          checkRunId,
          ghEnv,
          log,
        });
        log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: superseded (reviewed head moved)`);
        return { outcome: 'superseded' };
      }

      if (sandboxMode === 'docker') {
        const posted = await postHostedReview({ repo: canonicalRepo, prNumber, runJson, ghEnv, log });
        if (posted.outcome === 'already-reviewed') {
          return markAlreadyReviewed({
            repoCfg,
            canonicalRepo,
            prNumber,
            headSha,
            prevAttempts,
            startedAt,
            checkRunId,
            ghEnv,
            log,
          });
        }
        if (posted.outcome !== 'posted') {
          return recordRunFailure({
            repoCfg,
            canonicalRepo,
            prNumber,
            headSha,
            attempts: prevAttempts + 1,
            reason: `post-failed: ${posted.error ?? 'unknown'}`,
            stderrTail: runRes.stderrTail,
            startedAt,
            checkRunId,
            ghEnv,
            log,
          });
        }
      }

      let counts;
      try {
        counts = summarizeReview(runJson);
      } catch (err) {
        const attempts = prevAttempts + 1;
        await publishWithOutbox({
          stateDir: repoCfg.stateDir,
          canonicalRepo,
          prNumber,
          headSha,
          record: { status: 'failed', attempts, reason: `invalid-run-json: ${err.message}`, startedAt },
          decision: decideStatus({ outcome: 'failed', identityMode }),
          identityMode,
          checkRunId,
          ghEnv,
          log,
        });
        return { outcome: 'failed', reason: 'invalid-run-json', attempts };
      }

      await publishWithOutbox({
        stateDir: repoCfg.stateDir,
        canonicalRepo,
        prNumber,
        headSha,
        record: { status: 'done', attempts: prevAttempts + 1, reason: 'reviewed', counts, startedAt },
        decision: decideStatus({
          outcome: 'done',
          counts,
          onFindings: repoCfg.profile.onFindings,
          identityMode,
        }),
        identityMode,
        checkRunId,
        ghEnv,
        log,
      });
      log(`${canonicalRepo}#${prNumber}@${headSha.slice(0, 7)}: done (P0=${counts.p0} P1=${counts.p1} P2=${counts.p2})`);
      return { outcome: 'done', counts };
    }

    if (runRes.exitCode === 3) {
      return markAlreadyReviewed({
        repoCfg,
        canonicalRepo,
        prNumber,
        headSha,
        prevAttempts,
        startedAt,
        checkRunId,
        ghEnv,
        log,
      });
    }

    return recordRunFailure({
      repoCfg,
      canonicalRepo,
      prNumber,
      headSha,
      attempts: prevAttempts + 1,
      reason: runRes.timedOut ? 'timeout' : `exit-${runRes.exitCode}`,
      stderrTail: runRes.stderrTail,
      startedAt,
      checkRunId,
      ghEnv,
      log,
    });
  } finally {
    if (watchTimer) clearInterval(watchTimer);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    release(repoCfg.stateDir, canonicalRepo, prNumber, headSha, token, log);
  }
}
