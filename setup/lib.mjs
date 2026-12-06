import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ALLOWED_LANE_FIELDS = [
  'implementer',
  'model',
  'effort',
  'variant',
  'timeout',
  'readOnly',
  'sandbox',
  'permissionMode',
  'force',
  'provider',
];

function shellQuote(value) {
  return `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
}

/** Build a `delegate-fleet.v1` lane entry with only the provided dials. */
export function buildLaneEntry({ implementer, model = '', effort = '', variant = '' }) {
  const entry = { implementer };
  if (model) entry.model = model;
  if (effort) entry.effort = effort;
  if (variant) entry.variant = variant;
  return entry;
}

/** Strip non-schema metadata (such as `source` added by `config.mjs load`) from a lane object. */
export function sanitizeLaneEntry(lane) {
  const clean = {};
  for (const key of ALLOWED_LANE_FIELDS) {
    if (lane[key] !== undefined) clean[key] = lane[key];
  }
  return clean;
}

/**
 * Load ONLY global lanes via `delegate-setup/scripts/config.mjs load`.
 * Fails loudly if the existing global config is unreadable or corrupt.
 */
export function loadGlobalLanesDoc(delegateConfigScript) {
  // Run with --cwd in tmpdir so repo-local `.delegate/config.json` never leaks into global lanes.
  const loaded = spawnSync(process.execPath, [delegateConfigScript, 'load', '--cwd', os.tmpdir()], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (loaded.error) {
    throw new Error(`Failed to invoke delegate-setup config.mjs: ${loaded.error.message}`);
  }
  if (loaded.status !== 0) {
    throw new Error(`Existing delegate-skills config failed to load: ${(loaded.stderr || loaded.stdout || `exit ${loaded.status}`).trim()}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(loaded.stdout);
  } catch (err) {
    throw new Error(`delegate-setup config.mjs returned invalid JSON: ${err.message}`);
  }

  const lanes = {};
  for (const [name, lane] of Object.entries(parsed?.lanes || {})) {
    if (lane?.source && lane.source !== 'global') continue;
    lanes[name] = sanitizeLaneEntry(lane);
  }
  return { version: 'delegate-fleet.v1', lanes };
}

/**
 * Add or update a global lane through `delegate-setup/scripts/config.mjs`
 * so delegate-setup's own schema and validation rules are enforced.
 */
export function upsertLaneViaDelegateSetup({ delegateConfigScript, laneName, laneEntry }) {
  const doc = loadGlobalLanesDoc(delegateConfigScript);
  doc.lanes[laneName] = sanitizeLaneEntry(laneEntry);

  const tmpFile = path.join(os.tmpdir(), `drf-lane-${process.pid}-${crypto.randomUUID()}.json`);
  fs.writeFileSync(tmpFile, JSON.stringify(doc, null, 2), { mode: 0o600 });
  try {
    const res = spawnSync(process.execPath, [delegateConfigScript, 'write', '--scope', 'global', tmpFile], {
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (res.error) {
      throw new Error(`Failed to invoke delegate-setup config.mjs write: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error((res.stderr || res.stdout || `exit ${res.status}`).trim());
    }
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
  return doc.lanes;
}

/** Build argv for the bootstrap check, forwarding `--config` only when a path is set. */
export function buildBootstrapArgs(scriptPath, configPath) {
  return configPath ? [scriptPath, '--config', configPath] : [scriptPath];
}

/** Render a `.github/workflows/debate-review.yml` file for a CI-enabled repo. */
export function buildWorkflowYaml({ factoryDir, configPath, nodePath = process.execPath, runnerLabel = 'self-hosted' }) {
  const ciScript = path.join(factoryDir, 'ci', 'ci-run.mjs');
  return `name: debate-review

permissions: {}

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

concurrency:
  group: debate-review-\${{ github.repository }}-\${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    if: \${{ !github.event.pull_request.draft && github.event.pull_request.head.repo.full_name == github.repository }}
    runs-on: ${runnerLabel}
    steps:
      - name: Run debate-review-factory
        env:
          FACTORY_REPO: \${{ github.repository }}
          FACTORY_PR: \${{ github.event.pull_request.number }}
          FACTORY_CONFIG: ${configPath}
        run: |
          ${shellQuote(nodePath)} ${shellQuote(ciScript)}
`;
}

/** Run a command asynchronously without blocking the event loop (so TUI spinners stay smooth). */
export function runAsync(cmd, args = [], { encoding = 'utf8', timeout = 60_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const timer = timeout > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
      }, timeout)
      : null;

    child.stdout?.setEncoding(encoding);
    child.stderr?.setEncoding(encoding);
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status: null, stdout, stderr, error });
    });

    child.on('close', (status) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        status,
        stdout,
        stderr,
        error: timedOut ? new Error(`Command timed out after ${timeout}ms`) : undefined,
      });
    });
  });
}

/** Render systemd service and timer unit contents for the current machine. */
export function buildSystemdUnits({
  user,
  factoryDir,
  configPath,
  nodePath = process.execPath,
  pathEnv = process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
  homeDir = os.homedir(),
  pollIntervalMin = 3,
}) {
  const interval = Number.isInteger(pollIntervalMin) && pollIntervalMin >= 1 && pollIntervalMin <= 1440
    ? pollIntervalMin
    : 3;
  const unitWord = interval === 1 ? 'minute' : 'minutes';
  const pollScript = path.join(factoryDir, 'poller', 'poll.mjs');
  const service = `[Unit]
Description=debate-review-factory PR poller
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=${user}
WorkingDirectory=${factoryDir}
Environment=PATH=${pathEnv}
Environment=FACTORY_CONFIG=${configPath}
# Optional: uncomment to load AI CLI provider keys from a private env file (chmod 600)
# EnvironmentFile=${homeDir}/.config/debate-review-factory.env
ExecStart=${shellQuote(nodePath)} ${shellQuote(pollScript)}
TimeoutStopSec=30
NoNewPrivileges=true
# Docker sandbox mode needs the host-visible /tmp clone path (prepareHostWorktree uses os.tmpdir()); PrivateTmp hides it from dockerd.
PrivateTmp=false
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
`;

  const timer = `[Unit]
Description=Run debate-review-factory PR poller every ${interval} ${unitWord}

[Timer]
OnBootSec=1min
OnUnitInactiveSec=${interval}min
Unit=debate-review-poller.service

[Install]
WantedBy=timers.target
`;

  return { service, timer };
}

/** Resolve the OS username for systemd units without crashing in containers lacking `/etc/passwd`. */
export function resolveSetupUser({ userInfo = os.userInfo, env = process.env } = {}) {
  const fromEnv = [env?.USER, env?.LOGNAME, env?.USERNAME]
    .map((v) => (typeof v === 'string' ? v.trim() : ''))
    .find(Boolean);
  try {
    const info = userInfo();
    if (info?.username) return info.username;
  } catch {
    // Container / UID without /etc/passwd entry (uv_os_get_passwd ENOENT)
  }
  return fromEnv || 'container';
}

/** Return a clean starter config object preserving defaults. */
export function createStarterConfig() {
  return {
    schemaVersion: 1,
    defaults: {
      maxChangedFiles: 150,
      dailyLimit: 10,
      debounceSec: 120,
      maxAttempts: 3,
      stageTimeoutSec: 1800,
      reviewTimeoutSec: 5400,
      onTooLarge: 'warn',
      commentOnTooLarge: true,
    },
    identity: { mode: 'gh' },
    profiles: {},
    repos: {},
  };
}
