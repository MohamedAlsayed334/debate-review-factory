import fs from 'node:fs';
import path from 'node:path';
import { resolveReviewScript } from './skills.mjs';

const TOP_KEYS = new Set(['schemaVersion', 'defaults', 'identity', 'profiles', 'repos']);
const DEFAULT_KEYS = new Set([
  'reviewScript',
  'stateDir',
  'maxChangedFiles',
  'dailyLimit',
  'debounceSec',
  'maxAttempts',
  'stageTimeoutSec',
  'reviewTimeoutSec',
  'onTooLarge',
  'commentOnTooLarge',
  'minConfidence',
  'contested',
  'sandbox',
]);
const PROFILE_KEYS = new Set([
  'mainLane',
  'debateLane',
  'env',
  'onFindings',
  'onTooLarge',
  'commentOnTooLarge',
  'minConfidence',
  'contested',
]);
const REPO_KEYS = new Set([
  'profile',
  'trigger',
  'authors',
  'maxChangedFiles',
  'dailyLimit',
  'debounceSec',
  'maxAttempts',
  'stageTimeoutSec',
  'reviewTimeoutSec',
  'onTooLarge',
  'commentOnTooLarge',
]);
const IDENTITY_GH_KEYS = new Set(['mode']);
const IDENTITY_APP_KEYS = new Set(['mode', 'appId', 'installationId', 'privateKeyPath']);

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const REPO_SEGMENT_RE = /^(?!\.\.?$)[A-Za-z0-9._-]+$/;

/** Validate `OWNER/REPO` without dot-segment traversal. */
export function isValidRepoName(repoName) {
  if (typeof repoName !== 'string') return false;
  const parts = repoName.split('/');
  return parts.length === 2 && REPO_SEGMENT_RE.test(parts[0]) && REPO_SEGMENT_RE.test(parts[1]);
}
const SECRET_OR_DANGEROUS_ENV_RE = /^(NODE_OPTIONS|LD_PRELOAD|LD_LIBRARY_PATH|PATH|GH_TOKEN|GITHUB_TOKEN|FACTORY_CONFIG)$|TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i;

const SANDBOX_KEYS = new Set(['mode', 'image', 'network', 'extraMounts']);
const DEFAULT_DOCKER_IMAGE = 'debate-review-sandbox:latest';
const FORBIDDEN_MOUNT_RE = /(?:^|[\\/])\.git-credentials(?:$|[\\/:])|(?:^|[\\/])\.config[\\/]gh(?:$|[\\/:])|GH_TOKEN|GITHUB_TOKEN/i;

const DEFAULT_LIMITS = {
  maxChangedFiles: 150,
  dailyLimit: 10,
  debounceSec: 120,
  maxAttempts: 3,
  stageTimeoutSec: 1800,
  reviewTimeoutSec: 5400,
};

const LIMIT_BOUNDS = {
  maxChangedFiles: [1, 5000],
  dailyLimit: [1, 1000],
  debounceSec: [0, 3600],
  maxAttempts: [1, 10],
  stageTimeoutSec: [60, 7200],
  reviewTimeoutSec: [60, 14400],
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownKeys(obj, allowed, context) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown key "${key}" in ${context}`);
    }
  }
}

function assertNonEmptyString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
}

function assertBoundedInt(value, min, max, field) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
}

function assertAbsolutePath(value, field) {
  assertNonEmptyString(value, field);
  if (!path.isAbsolute(value)) {
    throw new Error(`${field} must be an absolute path`);
  }
}

function validateEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new Error(`${field} must be one of: ${allowed.join(', ')}`);
  }
}

function validateLimitsAndPolicies(obj, context) {
  for (const [key, [min, max]] of Object.entries(LIMIT_BOUNDS)) {
    if (obj[key] !== undefined) {
      assertBoundedInt(obj[key], min, max, `${context}.${key}`);
    }
  }
  if (obj.onTooLarge !== undefined) {
    validateEnum(obj.onTooLarge, ['warn', 'block'], `${context}.onTooLarge`);
  }
  if (obj.commentOnTooLarge !== undefined && typeof obj.commentOnTooLarge !== 'boolean') {
    throw new Error(`${context}.commentOnTooLarge must be a boolean`);
  }
  if (obj.minConfidence !== undefined) {
    if (typeof obj.minConfidence !== 'number' || !Number.isFinite(obj.minConfidence)
      || obj.minConfidence < 0 || obj.minConfidence > 1) {
      throw new Error(`${context}.minConfidence must be a number between 0 and 1`);
    }
  }
  if (obj.contested !== undefined) {
    validateEnum(obj.contested, ['post', 'drop'], `${context}.contested`);
  }
}

function validateIdentity(identity) {
  if (identity === undefined) return { mode: 'gh' };
  if (!isPlainObject(identity)) throw new Error('identity must be an object');
  validateEnum(identity.mode, ['gh', 'github-app'], 'identity.mode');

  if (identity.mode === 'gh') {
    assertKnownKeys(identity, IDENTITY_GH_KEYS, 'identity');
    return { mode: 'gh' };
  }

  assertKnownKeys(identity, IDENTITY_APP_KEYS, 'identity');
  for (const field of ['appId', 'installationId']) {
    const val = identity[field];
    const str = typeof val === 'number' && Number.isInteger(val) ? String(val) : val;
    if (typeof str !== 'string' || !/^[1-9][0-9]*$/.test(str)) {
      throw new Error(`identity.${field} must be a positive integer or numeric ID string`);
    }
  }
  assertAbsolutePath(identity.privateKeyPath, 'identity.privateKeyPath');
  return {
    mode: 'github-app',
    appId: String(identity.appId),
    installationId: String(identity.installationId),
    privateKeyPath: identity.privateKeyPath,
  };
}

function validateSandbox(raw) {
  if (raw === undefined) return { mode: 'host' };
  if (!isPlainObject(raw)) throw new Error('defaults.sandbox must be an object');
  assertKnownKeys(raw, SANDBOX_KEYS, 'defaults.sandbox');

  const mode = raw.mode ?? 'host';
  validateEnum(mode, ['host', 'docker'], 'defaults.sandbox.mode');

  let extraMounts = [];
  if (raw.extraMounts !== undefined) {
    if (!Array.isArray(raw.extraMounts)) {
      throw new Error('defaults.sandbox.extraMounts must be an array');
    }
    extraMounts = raw.extraMounts.map((mount, index) => validateMount(mount, `defaults.sandbox.extraMounts[${index}]`));
  }

  let network;
  if (raw.network !== undefined) {
    assertNonEmptyString(raw.network, 'defaults.sandbox.network');
    if (!/^[A-Za-z0-9_.:-]+$/.test(raw.network)) {
      throw new Error('defaults.sandbox.network must contain only letters, digits, dot, dash, underscore, or colon');
    }
    network = raw.network;
  }

  if (mode === 'host') return { mode: 'host' };

  const image = raw.image === undefined ? DEFAULT_DOCKER_IMAGE : raw.image;
  assertNonEmptyString(image, 'defaults.sandbox.image');

  return {
    mode: 'docker',
    image,
    ...(network ? { network } : {}),
    extraMounts,
  };
}

function validateMount(value, field) {
  assertNonEmptyString(value, field);
  if (FORBIDDEN_MOUNT_RE.test(value)) {
    throw new Error(`${field} must not mount GitHub credentials (${value})`);
  }

  const parts = value.split(':');
  if (parts.length < 2 || parts.length > 3) {
    throw new Error(`${field} must be hostPath:containerPath[:ro|rw]`);
  }
  const [hostPath, containerPath, mountMode] = parts;
  if (!path.isAbsolute(hostPath)) {
    throw new Error(`${field} host path must be absolute`);
  }
  if (!path.isAbsolute(containerPath)) {
    throw new Error(`${field} container path must be absolute`);
  }
  if (mountMode !== undefined && mountMode !== 'ro' && mountMode !== 'rw') {
    throw new Error(`${field} mount mode must be ro or rw`);
  }
  return value;
}

function validateProfile(name, profile) {
  const ctx = `profiles.${name}`;
  if (!PROFILE_NAME_RE.test(name)) {
    throw new Error(`Invalid profile name "${name}" (must match ${PROFILE_NAME_RE})`);
  }
  if (!isPlainObject(profile)) {
    throw new Error(`${ctx} must be an object`);
  }
  assertKnownKeys(profile, PROFILE_KEYS, ctx);
  assertNonEmptyString(profile.mainLane, `${ctx}.mainLane`);
  assertNonEmptyString(profile.debateLane, `${ctx}.debateLane`);
  if (profile.mainLane === profile.debateLane) {
    throw new Error(`${ctx}.mainLane and ${ctx}.debateLane must be different`);
  }
  validateEnum(profile.onFindings, ['comment', 'block'], `${ctx}.onFindings`);
  validateLimitsAndPolicies(profile, ctx);

  const env = {};
  if (profile.env !== undefined) {
    if (!isPlainObject(profile.env)) {
      throw new Error(`${ctx}.env must be an object`);
    }
    for (const [k, v] of Object.entries(profile.env)) {
      if (SECRET_OR_DANGEROUS_ENV_RE.test(k)) {
        throw new Error(`${ctx}.env.${k} is blocked (secret or dangerous runtime override)`);
      }
      if (typeof v !== 'string') {
        throw new Error(`${ctx}.env.${k} must be a string`);
      }
      env[k] = v;
    }
  }

  return {
    name,
    mainLane: profile.mainLane,
    debateLane: profile.debateLane,
    env,
    onFindings: profile.onFindings,
    ...(profile.onTooLarge !== undefined ? { onTooLarge: profile.onTooLarge } : {}),
    ...(profile.commentOnTooLarge !== undefined ? { commentOnTooLarge: profile.commentOnTooLarge } : {}),
    ...(profile.minConfidence !== undefined ? { minConfidence: profile.minConfidence } : {}),
    ...(profile.contested !== undefined ? { contested: profile.contested } : {}),
  };
}

function validateRepo(repoName, repo, profiles) {
  const ctx = `repos.${repoName}`;
  if (!isValidRepoName(repoName)) {
    throw new Error(`Invalid repo key "${repoName}" (expected OWNER/REPO without dot segments)`);
  }
  if (!isPlainObject(repo)) {
    throw new Error(`${ctx} must be an object`);
  }
  assertKnownKeys(repo, REPO_KEYS, ctx);
  assertNonEmptyString(repo.profile, `${ctx}.profile`);
  if (!profiles[repo.profile]) {
    throw new Error(`${ctx}.profile references unknown profile "${repo.profile}"`);
  }
  validateEnum(repo.trigger, ['poll', 'ci', 'both'], `${ctx}.trigger`);
  if (!Array.isArray(repo.authors) || repo.authors.length === 0) {
    throw new Error(`${ctx}.authors must be a non-empty array of GitHub logins`);
  }
  for (let i = 0; i < repo.authors.length; i += 1) {
    assertNonEmptyString(repo.authors[i], `${ctx}.authors[${i}]`);
  }
  validateLimitsAndPolicies(repo, ctx);
}

/** Validate an in-memory config object and return normalized config. */
export function validateConfig(raw, configPath = path.join(process.cwd(), 'config', 'factory.config.json')) {
  if (!isPlainObject(raw)) {
    throw new Error('Config root must be a JSON object');
  }
  assertKnownKeys(raw, TOP_KEYS, 'root');
  if (raw.schemaVersion !== 1) {
    throw new Error('schemaVersion must be 1');
  }

  const rawDefaults = raw.defaults ?? {};
  if (!isPlainObject(rawDefaults)) {
    throw new Error('defaults must be an object');
  }
  assertKnownKeys(rawDefaults, DEFAULT_KEYS, 'defaults');
  if (rawDefaults.reviewScript != null) {
    assertAbsolutePath(rawDefaults.reviewScript, 'defaults.reviewScript');
  }
  if (rawDefaults.stateDir != null) {
    assertAbsolutePath(rawDefaults.stateDir, 'defaults.stateDir');
  }
  validateLimitsAndPolicies(rawDefaults, 'defaults');

  const resolvedConfigDir = path.dirname(path.resolve(configPath));
  const resolvedStateDir = rawDefaults.stateDir
    ?? path.resolve(
      path.basename(resolvedConfigDir) === 'config' ? path.dirname(resolvedConfigDir) : resolvedConfigDir,
      'state'
    );

  const defaults = {
    reviewScript: rawDefaults.reviewScript ?? null,
    stateDir: resolvedStateDir,
    ...DEFAULT_LIMITS,
    onTooLarge: rawDefaults.onTooLarge ?? 'warn',
    commentOnTooLarge: rawDefaults.commentOnTooLarge ?? true,
    ...Object.fromEntries(
      Object.entries(rawDefaults).filter(([, v]) => v !== undefined)
    ),
    sandbox: validateSandbox(rawDefaults.sandbox),
  };

  if (defaults.reviewTimeoutSec < defaults.stageTimeoutSec) {
    throw new Error('defaults.reviewTimeoutSec must be >= defaults.stageTimeoutSec');
  }

  const identity = validateIdentity(raw.identity);

  if (!isPlainObject(raw.profiles) || Object.keys(raw.profiles).length === 0) {
    throw new Error('profiles must be a non-empty object');
  }
  const profiles = {};
  for (const [name, p] of Object.entries(raw.profiles)) {
    profiles[name] = validateProfile(name, p);
  }

  if (!isPlainObject(raw.repos)) {
    throw new Error('repos must be an object');
  }
  const repos = {};
  for (const [repoName, repo] of Object.entries(raw.repos)) {
    validateRepo(repoName, repo, profiles);
    repos[repoName] = { ...repo };
  }

  return { schemaVersion: 1, defaults, identity, profiles, repos };
}

/** Load and validate factory config from disk. */
export function loadConfig(configPath) {
  let content;
  try {
    content = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read config at ${configPath}: ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${err.message}`);
  }
  return validateConfig(parsed, configPath);
}

/** Resolve merged settings for one repo, or null if not configured. */
export function resolveRepo(config, repoName) {
  let matchedKey = null;
  if (Object.hasOwn(config.repos, repoName)) {
    matchedKey = repoName;
  } else {
    const lower = repoName.toLowerCase();
    matchedKey = Object.keys(config.repos).find((k) => k.toLowerCase() === lower) ?? null;
  }
  if (!matchedKey) return null;

  const repo = config.repos[matchedKey];
  const profile = config.profiles[repo.profile];
  const reviewScript = resolveReviewScript(config.defaults.reviewScript);

  const stageTimeoutSec = repo.stageTimeoutSec ?? config.defaults.stageTimeoutSec;
  const reviewTimeoutSec = repo.reviewTimeoutSec ?? config.defaults.reviewTimeoutSec;

  return {
    repo: matchedKey,
    trigger: repo.trigger,
    authors: [...repo.authors],
    profile,
    identity: config.identity,
    limits: {
      maxChangedFiles: repo.maxChangedFiles ?? config.defaults.maxChangedFiles,
      dailyLimit: repo.dailyLimit ?? config.defaults.dailyLimit,
      debounceSec: repo.debounceSec ?? config.defaults.debounceSec,
      maxAttempts: repo.maxAttempts ?? config.defaults.maxAttempts,
      stageTimeoutSec,
      reviewTimeoutSec: Math.max(reviewTimeoutSec, stageTimeoutSec),
    },
    onTooLarge: repo.onTooLarge ?? profile.onTooLarge ?? config.defaults.onTooLarge,
    commentOnTooLarge: repo.commentOnTooLarge ?? profile.commentOnTooLarge ?? config.defaults.commentOnTooLarge,
    minConfidence: profile.minConfidence ?? config.defaults.minConfidence,
    contested: profile.contested ?? config.defaults.contested,
    reviewScript,
    stateDir: config.defaults.stateDir,
    sandbox: {
      ...(config.defaults.sandbox ?? { mode: 'host' }),
      ...((config.defaults.sandbox?.extraMounts)
        ? { extraMounts: [...config.defaults.sandbox.extraMounts] }
        : {}),
    },
  };
}
