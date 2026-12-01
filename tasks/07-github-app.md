# Task 07 — GitHub App identity (reviews posted as a bot)

Goal: reviews and statuses are posted by `debate-review[bot]` instead of the VPS user account. The long-lived key never reaches a reviewer container.

## Human steps (ASK THE HUMAN; the agent cannot do these)
1. Create a GitHub App (Settings > Developer settings > GitHub Apps): no webhook (uncheck Active); repository permissions: Contents Read-only, Pull requests Read and write, Issues Read and write, Commit statuses Read and write (Checks optional, not used by this task). Installable only on this account.
2. Generate a private key (.pem); store it on the VPS at a path only the service user can read (`chmod 600`). Never in the repo.
3. Install the App on the repos to review; note the App ID and the Installation ID (from the installation URL or `gh api` as the App).
4. Put `appId`, `installationId` and `privateKeyPath` into the config under a new top-level `app` key. (Extend `core/config.mjs` validation: all three required if `app` exists; `privateKeyPath` absolute.)

## VERIFY FIRST
- Confirm `gh` honors the `GH_TOKEN` environment variable for `gh api` and for the posting calls `review-pr.mjs` makes: run `GH_TOKEN=<installation token> gh api user` style test as the human directs, and check how the review script invokes `gh` (does it pass its own token handling?). Paste evidence. If the script ignores `GH_TOKEN` = STOP.
- Confirm the tokens generated are accepted: the JWT must use RS256, `iss` = App ID, `iat` = now-60, `exp` = now+540 (under 10 minutes).

## Files
`core/app-token.mjs`, small edits to `core/runner.mjs` and `core/status.mjs` (token injection only), `core/config.mjs` (the `app` key), `test/app-token.test.mjs`

## Contracts
- `core/app-token.mjs`: `export async function getInstallationToken({appId, installationId, privateKeyPath})`: builds the JWT with `node:crypto` (`createSign('RSA-SHA256')`, base64url, no dependency), calls `POST https://api.github.com/app/installations/{id}/access_tokens` with `Authorization: Bearer <jwt>` using `fetch`, returns `{token, expiresAt}`. Caches in memory and refreshes when less than 5 minutes remain. NEVER logs or writes the token.
- `core/runner.mjs` / `core/status.mjs`: when `config.app` exists, set `GH_TOKEN` in the child's environment for the review process and for `gh api` status calls. The poller's own `gh pr list` calls may keep using the user login.
- If `app` is absent, behavior is unchanged.

## Tests
JWT structure test (3 base64url parts, header alg RS256, payload iss/iat/exp as specified) with a throwaway test key generated in the test; token cache refresh test with a fake fetch; assert the token string never appears in captured logs.

## Acceptance checks
- `node --test test/` passes.
- Real PR: the review comment author shows as `debate-review[bot]` (paste the comment URL and `gh api <comment url> --jq .user.login`).
- Status is posted by the bot (check the status `creator.login`).
- `grep -R "BEGIN" . --include=* -l` finds no private key in the repo.

## Do NOT
Store the key in the repo or in config contents (only its path). Pass the private key or the JWT to any child process (only the short-lived installation token).
