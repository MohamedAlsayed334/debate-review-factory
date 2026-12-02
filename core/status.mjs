import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;

function findingLevel(finding) {
  if (finding?.severity === 'blocking') {
    return finding.axis === 'security' ? 'P0' : 'P1';
  }
  return 'P2';
}

/**
 * Extract `{ p0, p1, p2 }` counts from `review-pr.mjs`'s `run.json`.
 * Throws if the document does not expose counts clearly (never defaults missing data to zero).
 */
export function summarizeReview(runLog) {
  if (!runLog || typeof runLog !== 'object') {
    throw new Error('Missing run.json object');
  }

  const finalFindings = runLog.stages?.final?.doc?.findings;
  if (Array.isArray(finalFindings)) {
    const counts = { p0: 0, p1: 0, p2: 0 };
    for (const f of finalFindings) {
      if (f?.status === 'withdrawn') continue;
      const lvl = findingLevel(f).toLowerCase();
      counts[lvl] += 1;
    }
    return counts;
  }

  const mainFindings = runLog.stages?.main?.doc?.findings;
  const debateNew = runLog.stages?.debate?.doc?.new_findings;
  if (Array.isArray(mainFindings) && mainFindings.length === 0 && (!Array.isArray(debateNew) || debateNew.length === 0)) {
    return { p0: 0, p1: 0, p2: 0 };
  }

  const body = runLog.posted?.body;
  if (typeof body === 'string') {
    const match = body.match(/<!--\s*debate-review\b[^>]*\bp0=(\d+)\s+p1=(\d+)\s+p2=(\d+)\b/);
    if (match) {
      return {
        p0: Number(match[1]),
        p1: Number(match[2]),
        p2: Number(match[3]),
      };
    }
  }

  throw new Error('run.json does not contain final findings or summary counts');
}

function truncate(text, max = 140) {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/**
 * Map a review lifecycle outcome to a GitHub Commit Status or Check Run payload.
 * `onTooLarge` is evaluated independently of `onFindings`.
 */
export function decideStatus({
  outcome,
  counts = null,
  onFindings = 'comment',
  onTooLarge = 'warn',
  identityMode = 'gh',
  changedFiles = 0,
}) {
  if (outcome === 'pending') {
    return {
      state: 'pending',
      description: 'debate-review running',
      checkRun: {
        status: 'in_progress',
        title: 'debate-review running',
        summary: 'Two-model debate review is currently running.',
      },
    };
  }

  if (outcome === 'superseded') {
    return {
      state: 'error',
      description: 'superseded by newer commit',
      checkRun: {
        status: 'completed',
        conclusion: 'cancelled',
        title: 'Superseded by newer commit',
        summary: 'A newer commit was pushed before this review finished.',
      },
    };
  }

  if (outcome === 'interrupted') {
    return {
      state: 'error',
      description: 'review interrupted, retrying',
      checkRun: {
        status: 'completed',
        conclusion: 'cancelled',
        title: 'Review interrupted',
        summary: 'The review worker shut down before completing; a later run will retry.',
      },
    };
  }

  if (outcome === 'already-reviewed') {
    return {
      state: 'success',
      description: 'already reviewed',
      checkRun: {
        status: 'completed',
        conclusion: identityMode === 'github-app' ? 'neutral' : 'success',
        title: 'Already reviewed',
        summary: 'This commit already has a debate-review comment on GitHub.',
      },
    };
  }

  if (outcome === 'too-large') {
    if (onTooLarge === 'block') {
      const desc = truncate(`blocked: too large (${changedFiles} files) — split PR`);
      return {
        state: 'failure',
        description: desc,
        checkRun: {
          status: 'completed',
          conclusion: 'failure',
          title: 'PR too large to review',
          summary: `Blocked: PR modifies ${changedFiles} files. Split the PR into smaller changes.`,
        },
      };
    }
    const desc = truncate(`not reviewed: too large (${changedFiles} files)`);
    return {
      state: 'success',
      description: desc,
      checkRun: {
        status: 'completed',
        conclusion: identityMode === 'github-app' ? 'neutral' : 'success',
        title: 'Not reviewed: PR too large',
        summary: `Skipped review because PR modifies ${changedFiles} files. Consider splitting it.`,
      },
    };
  }

  if (outcome === 'failed') {
    return {
      state: 'error',
      description: 'review failed, see logs',
      checkRun: {
        status: 'completed',
        conclusion: 'failure',
        title: 'Review failed',
        summary: 'Automated debate-review failed after maximum attempts. Check VPS logs.',
      },
    };
  }

  if (outcome === 'done') {
    if (!counts || typeof counts.p0 !== 'number' || typeof counts.p1 !== 'number' || typeof counts.p2 !== 'number') {
      return decideStatus({ outcome: 'failed', identityMode });
    }
    const hasBlocking = counts.p0 > 0 || counts.p1 > 0;
    if (!hasBlocking) {
      const desc = truncate(`no blocking findings (${counts.p2} P2)`);
      return {
        state: 'success',
        description: desc,
        checkRun: {
          status: 'completed',
          conclusion: 'success',
          title: 'No blocking findings',
          summary: `debate-review finished with 0 P0, 0 P1, ${counts.p2} P2 findings.`,
        },
      };
    }
    if (onFindings === 'block') {
      const desc = truncate(`${counts.p0} P0, ${counts.p1} P1 blocking findings`);
      return {
        state: 'failure',
        description: desc,
        checkRun: {
          status: 'completed',
          conclusion: 'failure',
          title: 'Blocking findings detected',
          summary: `debate-review found ${counts.p0} P0, ${counts.p1} P1, ${counts.p2} P2 findings.`,
        },
      };
    }
    const desc = truncate(`${counts.p0} P0, ${counts.p1} P1 found (comment-only mode)`);
    return {
      state: 'success',
      description: desc,
      checkRun: {
        status: 'completed',
        conclusion: 'success',
        title: 'Findings posted (comment-only)',
        summary: `debate-review found ${counts.p0} P0, ${counts.p1} P1, ${counts.p2} P2 findings (comment-only profile).`,
      },
    };
  }

  return null;
}

/**
 * Publish status via GitHub Commit Status (`gh`) or Checks API (`github-app`).
 * Returns `{ ok: true, checkRunId? }` on success, `{ ok: false }` on failure. Never throws.
 */
export async function setStatus({
  repo,
  sha,
  decision,
  identityMode = 'gh',
  checkRunId = null,
  env = process.env,
  log = console.error,
}) {
  if (!decision) return { ok: true };
  try {
    if (identityMode === 'github-app' && decision.checkRun) {
      const endpoint = checkRunId ? `repos/${repo}/check-runs/${checkRunId}` : `repos/${repo}/check-runs`;
      const method = checkRunId ? 'PATCH' : 'POST';
      const args = [
        'api',
        '-X',
        method,
        endpoint,
        '-f',
        'name=debate-review',
        '-f',
        `head_sha=${sha}`,
        '-f',
        `status=${decision.checkRun.status}`,
        '-f',
        `output[title]=${decision.checkRun.title}`,
        '-f',
        `output[summary]=${decision.checkRun.summary}`,
      ];
      if (decision.checkRun.conclusion) {
        args.push('-f', `conclusion=${decision.checkRun.conclusion}`);
      }
      const { stdout } = await execFileAsync('gh', args, { env, timeout: GH_TIMEOUT_MS });
      let createdId = checkRunId;
      try {
        const parsed = JSON.parse(stdout);
        if (parsed?.id) createdId = parsed.id;
      } catch {
        // fake gh or empty stdout
      }
      return { ok: true, checkRunId: createdId };
    }

    await execFileAsync(
      'gh',
      [
        'api',
        '-X',
        'POST',
        `repos/${repo}/statuses/${sha}`,
        '-f',
        `state=${decision.state}`,
        '-f',
        'context=debate-review',
        '-f',
        `description=${truncate(decision.description)}`,
      ],
      { env, timeout: GH_TIMEOUT_MS }
    );
    return { ok: true };
  } catch (err) {
    const shortSha = typeof sha === 'string' && sha.length > 0 ? sha.slice(0, 7) : 'unknown';
    log(`failed to set status on ${repo}@${shortSha}: ${err.message}`);
    return { ok: false };
  }
}

/** Post a single deduplicated PR comment advising the author to split a huge PR. Never throws. */
export async function postTooLargeComment({
  repo,
  prNumber,
  changedFiles,
  maxChangedFiles,
  env = process.env,
  log = console.error,
}) {
  const marker = '<!-- debate-review-too-large -->';
  try {
    const existing = await execFileAsync(
      'gh',
      ['api', `repos/${repo}/issues/${prNumber}/comments`, '--paginate', '-q', '.[].body'],
      { env, timeout: GH_TIMEOUT_MS }
    );
    if ((existing.stdout || '').includes(marker)) return true;

    const body = [
      marker,
      `Automated \`debate-review\` was skipped because this PR modifies **${changedFiles} files** (limit: **${maxChangedFiles}**).`,
      'Please split this PR into smaller PRs so it can be reviewed.',
    ].join('\n');

    await execFileAsync(
      'gh',
      ['pr', 'comment', String(prNumber), '--repo', repo, '--body', body],
      { env, timeout: GH_TIMEOUT_MS }
    );
    return true;
  } catch (err) {
    log(`failed to post too-large comment on ${repo}#${prNumber}: ${err.message}`);
    return false;
  }
}
