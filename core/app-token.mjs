import crypto from 'node:crypto';
import fs from 'node:fs';

const REFRESH_BUFFER_MS = 5 * 60 * 1000;
const TOKEN_TTL_FALLBACK_MS = 55 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 30_000;

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Create a short-lived RS256 JWT for GitHub App authentication (valid 9 minutes).
 * Never logs or returns the private key.
 */
export function createAppJwt({ appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!appId) throw new Error('appId is required for GitHub App JWT');
  if (!privateKeyPem) throw new Error('privateKeyPem is required for GitHub App JWT');

  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + 540,
    iss: String(appId),
  }));
  const signingInput = `${header}.${payload}`;
  const signature = crypto.sign('RSA-SHA256', Buffer.from(signingInput), privateKeyPem);
  return `${signingInput}.${base64Url(signature)}`;
}

/**
 * Exchange a GitHub App JWT for an installation access token.
 */
export async function fetchInstallationToken({
  appId,
  installationId,
  privateKeyPath,
  fetchImpl = globalThis.fetch,
  apiBase = 'https://api.github.com',
}) {
  let privateKeyPem;
  try {
    privateKeyPem = fs.readFileSync(privateKeyPath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read GitHub App private key at ${privateKeyPath}: ${err.message}`);
  }

  const jwt = createAppJwt({ appId, privateKeyPem });
  const url = `${apiBase.replace(/\/$/, '')}/app/installations/${encodeURIComponent(String(installationId))}/access_tokens`;

  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jwt}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'debate-review-factory',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    throw new Error(`GitHub App token request failed (${response.status}): ${bodyText.slice(0, 200)}`);
  }

  const data = await response.json();
  if (!data?.token) {
    throw new Error('GitHub App token response missing token field');
  }

  const expiresAtMs = data.expires_at ? Date.parse(data.expires_at) : Date.now() + TOKEN_TTL_FALLBACK_MS;
  return {
    token: data.token,
    expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + TOKEN_TTL_FALLBACK_MS,
  };
}

/**
 * Build an environment overlay for `gh` and `git` using an installation token.
 * Configures `git` via env (`GIT_CONFIG_COUNT`) to ask `gh auth git-credential` without
 * mutating ~/.gitconfig or placing tokens on command-line arguments.
 */
export function buildGitHubAuthEnv(token) {
  return {
    GH_TOKEN: token,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '!gh auth git-credential',
  };
}

/**
 * Create a cached auth-env provider for `config.identity`.
 * Supports `provider({ forceRefresh: true })` and `provider.invalidate()`.
 * Returns `null` when `identity.mode === 'gh'`.
 */
export function createAuthEnvProvider(identity, deps = {}) {
  if (!identity || identity.mode === 'gh') {
    const noop = async () => null;
    noop.invalidate = () => {};
    return noop;
  }

  let cached = null;
  const provider = async ({ forceRefresh = false } = {}) => {
    if (!forceRefresh && cached && Date.now() + REFRESH_BUFFER_MS < cached.expiresAtMs) {
      return buildGitHubAuthEnv(cached.token);
    }
    cached = await fetchInstallationToken({
      appId: identity.appId,
      installationId: identity.installationId,
      privateKeyPath: identity.privateKeyPath,
      ...deps,
    });
    return buildGitHubAuthEnv(cached.token);
  };
  provider.invalidate = () => {
    cached = null;
  };
  return provider;
}
