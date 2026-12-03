import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGh } from './gh.mjs';

const DEFAULT_DOCKER_IMAGE = 'debate-review-sandbox:latest';
const CONTAINER_REVIEW_SCRIPT = '/opt/skills/debate-review/scripts/review-pr.mjs';
const GIT_TIMEOUT_MS = 10 * 60 * 1000;
const GH_TIMEOUT_MS = 30_000;
const OUTPUT_LIMIT = 16 * 1024 * 1024;
const TAIL_LIMIT = 2000;

// Keep this list aligned with debate-review's scripts/lib/agent-config.mjs. A PR must never be
// able to make a reviewer CLI load hooks/plugins/MCP servers from its own checkout.
const AGENT_CONFIG_PATHS = Object.freeze([
  '.claude',
  '.codex',
  '.opencode',
  'opencode.json',
  'opencode.jsonc',
  '.mcp.json',
  '.cursor',
  '.gemini',
  '.pi',
  '.grok',
  '.vscode/mcp.json',
]);

// Everything that could carry a GitHub token or point a tool at host credentials. The container
// never receives these keys, and the docker CLI process itself is kept free of them too.
const BLOCKED_ENV_KEY_RE = /^(?:GH_|GITHUB_|GIT_CONFIG_|GIT_ASKPASS$|SSH_AUTH_SOCK$|FACTORY_CONFIG$)/i;
const SECRET_ENV_KEY_RE = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY)(?:$|_)/i;

function appendTail(current, chunk) {
  const combined = current + chunk.toString('utf8');
  return combined.length > TAIL_LIMIT ? combined.slice(-TAIL_LIMIT) : combined;
}

function capOutput(current, chunk) {
  const combined = current + chunk.toString('utf8');
  return combined.length > OUTPUT_LIMIT ? combined.slice(-OUTPUT_LIMIT) : combined;
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Remove GitHub tokens, credential helpers, and other secret-looking values from an env map. */
export function sanitizeEnv(env = {}) {
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (BLOCKED_ENV_KEY_RE.test(key) || SECRET_ENV_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/** Run a command in its own process group, collecting output and optionally feeding stdin. */
function runCommand(
  cmd,
  args,
  {
    env = process.env,
    input = null,
    timeoutMs = 0,
    onChild = null,
    allowExitCodes = [0],
    resolveAnyExit = false,
  } = {}
) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { detached: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    if (onChild) onChild(child);

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    child.stdout?.on('data', (chunk) => { stdout = capOutput(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = capOutput(stderr, chunk); });
    child.stdin?.on('error', () => {});

    child.on('error', (err) => settle(reject, err));
    child.on('close', (code, signal) => {
      const result = {
        code: code ?? (timedOut ? 124 : 1),
        signal,
        stdout,
        stderr,
        timedOut,
      };
      if (resolveAnyExit) {
        settle(resolve, result);
        return;
      }
      if (allowExitCodes.includes(result.code) && !timedOut) {
        settle(resolve, result);
        return;
      }
      const detail = stderr.trim() ? `: ${stderr.trim().slice(-500)}` : '';
      const err = new Error(`${cmd} ${args.join(' ')} exited ${result.code}${detail}`);
      err.result = result;
      settle(reject, err);
    });

    if (input != null) child.stdin?.end(input);
    else child.stdin?.end();

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) killGroup(child.pid, 'SIGTERM');
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

function buildGitEnv(env) {
  const result = { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' };
  if (result.GIT_CONFIG_COUNT === undefined) {
    result.GIT_CONFIG_COUNT = '1';
    result.GIT_CONFIG_KEY_0 = 'credential.helper';
    result.GIT_CONFIG_VALUE_0 = '!gh auth git-credential';
  }
  return result;
}

function removeNoFollow(abs) {
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return;
    throw err;
  }
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const name of fs.readdirSync(abs)) removeNoFollow(path.join(abs, name));
    fs.rmdirSync(abs);
    return;
  }
  fs.unlinkSync(abs);
}

async function isTracked(dir, rel, gitEnv, onChild) {
  try {
    const result = await runCommand('git', ['-C', dir, 'ls-files', '--', rel], {
      env: gitEnv,
      timeoutMs: GH_TIMEOUT_MS,
      onChild,
    });
    return result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Delete untracked agent-config paths from the disposable host checkout. Tracked paths are left in
 * place because deleting them would dirty the worktree and inject fake deletions into the review
 * diff; review-pr.mjs removes those from its own snapshot after computing the diff.
 */
export async function stripAgentConfig(dir, { env = process.env, onChild = null } = {}) {
  const gitEnv = buildGitEnv(env);
  for (const rel of AGENT_CONFIG_PATHS) {
    if (await isTracked(dir, rel, gitEnv, onChild)) continue;
    removeNoFollow(path.join(dir, rel));
  }
}

/**
 * Create a disposable clone of the PR head on the host, with the base commit available locally.
 * The clone uses the host's git/gh auth and is removed by `cleanup()` after the container exits.
 */
export async function prepareHostWorktree({
  repo,
  prNumber,
  headSha,
  baseSha,
  env = process.env,
  onChild = null,
  log = () => {},
}) {
  if (!repo || !prNumber || !headSha || !baseSha) {
    throw new Error('prepareHostWorktree requires repo, prNumber, headSha, and baseSha');
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drf-sandbox-worktree-'));
  const gitEnv = buildGitEnv(env);
  const git = (args, options = {}) => runCommand('git', args, {
    env: gitEnv,
    timeoutMs: GIT_TIMEOUT_MS,
    onChild,
    ...options,
  });

  try {
    log(`preparing disposable worktree for ${repo}#${prNumber}@${headSha.slice(0, 7)}`);
    await git([
      'clone',
      '--quiet',
      '--no-checkout',
      '--no-tags',
      '--single-branch',
      `https://github.com/${repo}.git`,
      dir,
    ]);
    await git(['-C', dir, 'fetch', '--quiet', 'origin', `pull/${prNumber}/head`]);
    await git(['-C', dir, 'fetch', '--quiet', 'origin', baseSha]);
    await git(['-C', dir, 'checkout', '--quiet', '--detach', headSha]);
    // Force a host-side diff so every blob the container will need is already in the clone.
    await git(['-C', dir, 'diff', '--quiet', `${baseSha}...${headSha}`], { allowExitCodes: [0, 1] });
    await stripAgentConfig(dir, { env: gitEnv, onChild });

    return {
      dir,
      cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
    };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

async function resolveBaseSha({ repo, prNumber, env }) {
  const result = await runGh(
    ['api', `repos/${repo}/pulls/${prNumber}`, '-q', '.base.sha'],
    { env, timeoutMs: GH_TIMEOUT_MS }
  );
  const sha = result.stdout.trim();
  if (!sha) throw new Error(`could not resolve base SHA for ${repo}#${prNumber}`);
  return sha;
}

function containerNameFor(repo, prNumber, headSha) {
  const safeRepo = String(repo).replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  const safeSha = String(headSha).slice(0, 12).replace(/[^A-Za-z0-9_.-]/g, '');
  const suffix = crypto.randomUUID().slice(0, 8);
  return `drf-${safeRepo}-${prNumber}-${safeSha}-${suffix}`.toLowerCase();
}

/** Build the locked-down `docker run` argument list. Exported for focused tests. */
export function buildDockerArgs({
  containerName,
  image = DEFAULT_DOCKER_IMAGE,
  network,
  extraMounts = [],
  worktree,
  outDir,
  baseSha,
  mainLane,
  debateLane,
  minConfidence = undefined,
  contested = undefined,
  stageTimeoutSec = 1800,
  containerEnv = {},
}) {
  const args = [
    'run',
    '--rm',
    '--init',
    '--name',
    containerName,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid',
    '-v',
    `${worktree}:/work:ro`,
    '-v',
    `${outDir}:/out:rw`,
  ];

  if (network) args.push('--network', network);
  for (const mount of extraMounts) args.push('-v', mount);
  for (const [key, value] of Object.entries(containerEnv)) {
    args.push('-e', `${key}=${value}`);
  }

  args.push(
    '--workdir',
    '/work',
    image,
    'node',
    CONTAINER_REVIEW_SCRIPT,
    '--local',
    '--repo-dir',
    '/work',
    '--base',
    baseSha,
    '--main-lane',
    mainLane,
    '--debate-lane',
    debateLane,
    '--out-dir',
    '/out',
    '--timeout',
    `${stageTimeoutSec}s`
  );
  if (contested) args.push('--contested', contested);
  if (minConfidence !== undefined) args.push('--min-confidence', String(minConfidence));

  return args;
}

/**
 * Run `review-pr.mjs --local` inside a disposable Docker container.
 * Returns `{ promise, cancel, containerName }`; the worktree is cleaned up in `finally`.
 */
export function runSandboxReview({
  repo,
  prNumber,
  headSha,
  baseSha = null,
  mainLane,
  debateLane,
  minConfidence = undefined,
  contested = undefined,
  sandbox = {},
  env = {},
  ghEnv = null,
  outDir,
  stageTimeoutSec = 1800,
  timeoutSec = 5400,
  log = console.error,
}) {
  if (!outDir) throw new Error('runSandboxReview requires outDir');

  const image = sandbox.image || DEFAULT_DOCKER_IMAGE;
  const network = sandbox.network;
  const extraMounts = Array.isArray(sandbox.extraMounts) ? sandbox.extraMounts : [];
  const containerName = containerNameFor(repo, prNumber, headSha);
  const hostGhEnv = ghEnv ?? { ...process.env, ...env };
  const dockerEnv = sanitizeEnv({ ...process.env, ...env });
  const containerEnv = sanitizeEnv(env);

  let finished = false;
  let cancelled = false;
  let prepared = null;
  let dockerChild = null;
  let prepChild = null;
  let cancelTimer = null;

  function killContainer() {
    try {
      const killer = spawn('docker', ['rm', '-f', containerName], {
        detached: true,
        env: dockerEnv,
        stdio: 'ignore',
      });
      killer.unref();
    } catch {
      // best effort: the container may not have started yet
    }
  }

  function cancel() {
    if (finished) return;
    cancelled = true;
    if (prepChild?.pid) killGroup(prepChild.pid, 'SIGTERM');
    if (dockerChild?.pid) killGroup(dockerChild.pid, 'SIGTERM');
    killContainer();
    if (!cancelTimer) {
      cancelTimer = setTimeout(() => {
        if (!finished && dockerChild?.pid) killGroup(dockerChild.pid, 'SIGKILL');
      }, 10_000);
      cancelTimer.unref();
    }
  }

  const promise = (async () => {
    let stdoutTail = '';
    let stderrTail = '';
    let timedOut = false;
    let timeoutHandle = null;

    try {
      const resolvedBase = baseSha || await resolveBaseSha({ repo, prNumber, env: hostGhEnv });
      prepared = await prepareHostWorktree({
        repo,
        prNumber,
        headSha,
        baseSha: resolvedBase,
        env: hostGhEnv,
        onChild: (child) => { prepChild = child; },
        log,
      });
      prepChild = null;

      if (cancelled) {
        return { exitCode: 130, signal: 'SIGTERM', timedOut, stdoutTail, stderrTail, cancelled };
      }

      fs.mkdirSync(outDir, { recursive: true });
      const args = buildDockerArgs({
        containerName,
        image,
        network,
        extraMounts,
        worktree: prepared.dir,
        outDir,
        baseSha: resolvedBase,
        mainLane,
        debateLane,
        minConfidence,
        contested,
        stageTimeoutSec,
        containerEnv,
      });

      timeoutHandle = setTimeout(() => {
        timedOut = true;
        cancel();
      }, timeoutSec * 1000);
      timeoutHandle.unref();

      const result = await runCommand('docker', args, {
        env: dockerEnv,
        onChild: (child) => { dockerChild = child; },
        resolveAnyExit: true,
      });

      stdoutTail = appendTail('', result.stdout);
      stderrTail = appendTail('', result.stderr);
      return {
        // A cancelled run is never a success, even if the container happened to exit 0 on SIGTERM.
        exitCode: cancelled ? 130 : result.code,
        signal: result.signal,
        timedOut,
        stdoutTail,
        stderrTail,
        cancelled,
      };
    } catch (err) {
      stderrTail = appendTail(stderrTail, `\n${err.message}`);
      return { exitCode: 1, signal: null, timedOut, stdoutTail, stderrTail, cancelled };
    } finally {
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (cancelTimer) clearTimeout(cancelTimer);
      if (prepared) prepared.cleanup();
    }
  })();

  return { promise, cancel, containerName };
}

function printReview({ head, body, comments, write }) {
  write(`\n===== REVIEW BODY (${head.slice(0, 7)}) =====\n${body}\n`);
  for (const comment of comments) {
    const range = comment.start_line ? `${comment.start_line}-${comment.line}` : String(comment.line);
    write(`\n===== ${comment.path}:${range} =====\n${comment.body}\n`);
  }
  write('\n(dry-run: nothing posted)\n');
}

function buildReviewPayload(head, body, comments) {
  return {
    commit_id: head,
    event: 'COMMENT',
    body,
    comments: comments.map((comment) => ({
      path: comment.path,
      line: comment.line,
      side: 'RIGHT',
      body: comment.body,
      ...(comment.start_line
        ? { start_line: comment.start_line, start_side: 'RIGHT' }
        : {}),
    })),
  };
}

/**
 * Host-side poster: read the review that the sandboxed run wrote to out/run.json and post one
 * COMMENT review with the host's gh credentials. In dry-run mode it prints instead of posting.
 */
export async function postHostedReview({
  repo,
  prNumber,
  runJson,
  ghEnv = process.env,
  dryRun = false,
  log = console.error,
  write = (chunk) => process.stdout.write(chunk),
}) {
  const head = runJson?.pr?.head;
  const body = runJson?.posted?.body;
  const comments = runJson?.posted?.comments;

  if (typeof head !== 'string' || head.length === 0) {
    return { outcome: 'failed', error: 'run.json is missing pr.head' };
  }
  if (typeof body !== 'string' || !Array.isArray(comments)) {
    return { outcome: 'failed', error: 'run.json is missing posted.body or posted.comments' };
  }

  if (dryRun) {
    printReview({ head, body, comments, write });
    return { outcome: 'dry-run', head };
  }

  const marker = `<!-- debate-review head=${head}`;
  try {
    const existing = await runGh(
      ['api', `repos/${repo}/pulls/${prNumber}/reviews`, '--paginate', '-q', '.[].body'],
      { env: ghEnv, timeoutMs: GH_TIMEOUT_MS }
    );
    if (existing.stdout.includes(marker)) {
      log(`${repo}#${prNumber}@${head.slice(0, 7)}: already reviewed on GitHub`);
      return { outcome: 'already-reviewed', head };
    }

    const payload = buildReviewPayload(head, body, comments);
    const posted = await runGh(
      ['api', '-X', 'POST', `repos/${repo}/pulls/${prNumber}/reviews`, '--input', '-'],
      { env: ghEnv, input: JSON.stringify(payload), timeoutMs: GH_TIMEOUT_MS }
    );

    let parsed = {};
    try {
      parsed = JSON.parse(posted.stdout);
    } catch {
      // A fake gh or an empty response still means the API call succeeded.
    }
    return {
      outcome: 'posted',
      head,
      reviewId: parsed.id ?? null,
      url: parsed.html_url ?? null,
    };
  } catch (err) {
    log(`failed to post sandboxed review on ${repo}#${prNumber}: ${err.message}`);
    return { outcome: 'failed', head, error: err.message };
  }
}
