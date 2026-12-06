# AGENTS.md

## Project Overview

`debate-review-factory` is a portable service that reviews GitHub pull requests with two independent
reviewer lanes/models (the `debate-review` skill), has them debate the findings, then posts one
consolidated review, inline comments, and a `debate-review` commit status/check that can gate merging.

- **Modes** (`repos.<OWNER/REPO>.trigger`): `poll`, `ci`, or `both`.
  - `poll` scans open PRs from `poller/poll.mjs` (typically a systemd timer).
  - `ci` reviews one PR from `ci/ci-run.mjs` (typically a self-hosted GitHub Actions runner).
  - `both` runs either entrypoint; atomic per-head claims in `core/state.mjs` prevent duplicate reviews.
- **Reviewers**: any two read-only-capable CLI/model lanes (for example two `opencode` models, or
  `agy` + `opencode`, `claude` + `codex`). Lane names resolve through `delegate-skills`.
- **Identity** (`identity.mode`): `gh` uses the authenticated `gh` CLI and Commit Statuses;
  `github-app` uses an installation token (`core/app-token.mjs`) and Check Runs.
- **Sandbox** (`defaults.sandbox.mode`): `host` runs reviewers directly; `docker` uses
  `core/sandbox.mjs` and `Dockerfile` so the container reviews a read-only checkout without `gh` or
  GitHub tokens.

All policy lives in the host's `config/factory.config.json`, never in the reviewed repository.

## Repository Layout

- `core/` — shared engine:
  - `config.mjs` validates the strict schema and resolves merged per-repo settings.
  - `gh.mjs` is the single `gh` CLI wrapper (`runGh`, `isTransientGhError`).
  - `eligibility.mjs` skips drafts, forks, untrusted authors, and oversized PRs.
  - `state.mjs` owns atomic claims, result records, daily limits, and state paths.
  - `review.mjs` orchestrates `reviewIfEligible` with debounce, mid-run cancellation, and status posting.
  - `runner.mjs` launches `review-pr.mjs` on the host; `sandbox.mjs` runs it in Docker.
  - `status.mjs` maps outcomes to statuses/check runs and posts the deduplicated too-large comment.
  - `app-token.mjs` builds GitHub App JWTs/installation tokens; `skills.mjs` locates installed skills.
- `poller/poll.mjs` — polling entrypoint (`listOpenPRNumbers`, `runPoll`, `parseArgs`).
- `ci/ci-run.mjs` — CI entrypoint for one PR (`resolveCiTarget`, `runCi`, `parseArgs`).
- `setup/` — interactive setup wizard (`wizard.mjs`, `lib.mjs`, `ui.mjs`).
- `bootstrap/install.mjs` — installs/verifies `debate-review` and `delegate-skills`, checks Node/git/gh,
  and validates configured lanes. `bootstrap/check-lanes.mjs` is a thin `npm run check` wrapper around
  the installed skill's own `review-pr.mjs --check`.
- `templates/debate-review.yml` — GitHub Actions workflow template for CI mode.
- `test/` — `node:test` suites for each core module and the entrypoints.
- `docs/USAGE.md` — documentation index. The split guides are `docs/getting-started.md`,
  `docs/configuration.md`, `docs/deployment.md`, `docs/github-app.md`, `docs/docker.md`,
  `docs/commands.md`, `docs/troubleshooting.md`, and `docs/development.md`; `docs/plan.md` is the
  architecture and scope doc.
- `systemd/` — poller service and timer templates.
- `Dockerfile` — minimal non-root `node:24-slim` sandbox image with skills and without `gh`.
- `config/factory.config.example.json` — example config. `config/factory.config.json`, `state/`, and
  `generated/` are local, gitignored runtime paths.

## Commands

- `npm test` — run `node --test test/*.test.mjs`.
- `npm run setup` — run the interactive wizard (`node setup/wizard.mjs`).
- `npm run poll` — poll configured repos and post real reviews/statuses.
- `npm run poll:watch` — run `poll` continuously in a sequential foreground loop (default `--interval 180`s).
- `npm run poll:watch:bg` / `poll:watch:status` / `poll:watch:stop` — manage a detached background watcher (`state/poll-watch.pid`, `poller.log`).
- `npm run poll -- --dry-run` — preview eligible reviews without claiming, posting, or enforcing the
  daily limit.
- `npm run ci` — review one PR (`node ci/ci-run.mjs`; pass `--repo OWNER/REPO --pr N` or set
  `FACTORY_REPO` / `FACTORY_PR`, with `GITHUB_EVENT_PATH` as a fallback).
- `npm run bootstrap` — install/verify skills and validate config/lanes (`-- --check-only` and
  `-- --update` are supported).
- `npm run check` — run the installed skill's own `review-pr.mjs --check` for every configured
  profile (or one with `-- --profile NAME`, or an explicit pair with `-- --main-lane` /
  `-- --debate-lane`); the factory prints the skill's output and warning unchanged.
- `npm run install-skills` — **does not exist** in `package.json`; use `npm run bootstrap` (or
  `npm run setup`) to install skills.

## Conventions & Guardrails

- **Runtime**: ESM only (`"type": "module"`, `.mjs` files) and **zero external runtime npm
  dependencies**; use Node built-ins. `package.json` currently declares `engines.node: ">=18"`, the
  Docker image is `node:24-slim`, and the live checks ran on Node 24. Keep code compatible with the
  declared floor unless the floor is deliberately raised.
- **GitHub CLI**: all `gh` calls must go through `runGh` in `core/gh.mjs` (no shell, optional stdin and
  timeout). `runGh` retries transient network/5xx failures with backoff but never retries
  401/403/404/422 or `ENOENT` (missing `gh`).
- **State and config during tests**: never mutate `config/factory.config.json` or `state/` in the repo.
  Point tests and live checks at isolated `/tmp` configs and state directories.
- **Secrets**: do not commit secrets, PEM/private keys, tokens, or `config/factory.config.json`.
  `.gitignore` already excludes `config/factory.config.json`, `state/`, `generated/`, `node_modules/`,
  `.env`, `*.pem`, and `*.log`. Do not run setup with `sudo`.
- **After edits**: always run `npm test`.

## Git Commits messages

Follow Conventional Commits:: `<type>(<optional scope>): <summary>` — e.g. `feat(auth): add password reset flow`
- Allowed types:  
  - `feat` — new feature
  - `fix` — bug fix
  - `refactor` — code change that is neither feat nor fix
  - `docs` — documentation only
  - `test` — adding or fixing tests
  - `chore` — tooling, config, dependencies, housekeeping
  - `perf` — performance improvement
  - `style` — formatting, whitespace, no logic change
  - `build` — build system or dependency changes
  - `ci` — CI/CD configuration changes
  - `revert` — revert of a previous commit
- Scope: short lowercase noun for the affected area (`api`, `ui`, `db`, `auth`...). Omit if hard to name.
- Summary line: imperative mood ("add", not "added"), lowercase start, no trailing period, max ~72 chars.
- Body (optional, separated by a blank line): what and why, not how. Wrap at ~72 chars.
- Breaking changes: add `!` after type (e.g. `feat!:` change public API response shape) and a `BREAKING CHANGE:` footer describing the migration.
- Reference issues in the footer/trailer when applicable: `Closes #42`, `Refs #17`.
- Never commit secrets, generated files, or unrelated changes in the same commit.
- One logical change per commit — don't mix unrelated refactors into a feature commit.
