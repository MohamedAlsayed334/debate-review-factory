# Development

Back to [documentation index](USAGE.md) · Previous: [Troubleshooting](troubleshooting.md)

Developer docs for `debate-review-factory`. The runtime is ESM-only (`"type": "module"`, `.mjs` files),
uses Node built-ins only, and declares **zero external runtime npm dependencies**.

## Layout

| Path | Contents |
| --- | --- |
| `core/config.mjs` | Strict schema validation and merged per-repo settings. |
| `core/gh.mjs` | The single `gh` CLI wrapper (`runGh`, `isTransientGhError`). |
| `core/eligibility.mjs` | Skips drafts, forks, untrusted authors, and oversized PRs. |
| `core/state.mjs` | Atomic claims, result records, daily limits, and state paths. |
| `core/review.mjs` | `reviewIfEligible` orchestration: debounce, mid-run cancellation, status posting. |
| `core/runner.mjs` / `core/sandbox.mjs` | Launch `review-pr.mjs` on the host or in Docker. |
| `core/status.mjs` | Outcome → status/check mapping and the deduplicated too-large comment. |
| `core/app-token.mjs` | GitHub App JWT and installation tokens. |
| `core/skills.mjs` | Locates installed skills (`review-pr.mjs`, `delegate-setup`). |
| `poller/poll.mjs` | Polling entrypoint (`listOpenPRNumbers`, `runPoll`, `parseArgs`). |
| `ci/ci-run.mjs` | CI entrypoint for one PR (`resolveCiTarget`, `runCi`, `parseArgs`). |
| `setup/` | Interactive wizard (`wizard.mjs`, `lib.mjs`, `ui.mjs`). |
| `bootstrap/install.mjs` | Installs/verifies skills, checks Node/git/gh, validates config and lanes. |
| `bootstrap/check-lanes.mjs` | Thin `npm run check` wrapper around the skill's `review-pr.mjs --check`. |
| `templates/debate-review.yml` | GitHub Actions workflow template for CI mode. |
| `test/` | `node:test` suites for every core module and both entrypoints. |
| `systemd/` | Poller service and timer templates. |
| `Dockerfile` | Minimal non-root `node:24-slim` sandbox image with skills and without `gh`. |

## Tests

```bash
npm test                  # node --test test/*.test.mjs
node --test test/config.test.mjs   # one suite
node --test test/                 # same as npm test
```

The suites:

| Suite | Covers |
| --- | --- |
| `test/config.test.mjs` | Schema validation, merging, repo resolution order. |
| `test/eligibility.test.mjs` | Drafts, forks, author allowlist, size limits. |
| `test/state.test.mjs` | Claims, token release, stale/failed reclaim, corrupt quarantine, UTC counting. |
| `test/review.test.mjs` | `reviewIfEligible` debounce, cancellation, and outcomes. |
| `test/status.test.mjs` | Findings parsing, lifecycle outcomes, check runs, too-large comment dedupe. |
| `test/app-token.test.mjs` | JWTs, installation tokens, refresh. |
| `test/gh.test.mjs` | `runGh` invocation, stdin, timeout, transient retries. |
| `test/runner.test.mjs`, `test/sandbox.test.mjs` | Host launch and Docker command construction. |
| `test/poller.test.mjs`, `test/ci.test.mjs` | Entrypoint argument and target resolution. |
| `test/setup.test.mjs`, `test/check-lanes.test.mjs` | Wizard helpers and the lane-check wrapper. |

Tests must never mutate `config/factory.config.json` or `state/` in the repo. Use isolated `/tmp`
configs and state directories.

## Conventions and guardrails

- **Runtime**: ESM only, Node built-ins only. `package.json` declares `engines.node: ">=18"`, the Docker
  image is `node:24-slim`, and the live checks ran on Node 24. Keep code compatible with the declared
  floor unless the floor is deliberately raised.
- **GitHub CLI**: every `gh` call goes through `runGh` in `core/gh.mjs` (no shell, optional stdin and
  timeout). `runGh` retries transient network/5xx failures with backoff but never retries
  401/403/404/422 or `ENOENT` (missing `gh`).
- **State and config during tests**: never mutate `config/factory.config.json` or `state/` in the repo.
  Point tests and live checks at isolated `/tmp` configs and state directories.
- **Secrets**: do not commit secrets, PEM/private keys, tokens, or `config/factory.config.json`.
  `.gitignore` already excludes `config/factory.config.json`, `state/`, `generated/`, `node_modules/`,
  `.env`, `*.pem`, and `*.log`. Do not run setup with `sudo`.
- **After edits**: always run `npm test`.

## Adding a module

1. Put the logic in `core/<name>.mjs` as exported functions; no CLI parsing or I/O side effects at import
   time.
2. Call the module from `core/review.mjs`, `poller/poll.mjs`, or `ci/ci-run.mjs` rather than duplicating
   orchestration.
3. Add `test/<name>.test.mjs` using `node:test` and `node:assert/strict`, with `/tmp` fixtures.
4. If it changes policy or config, update `core/config.mjs`, the example config, and
   [`configuration.md`](configuration.md).
5. Run `npm test`.

## Adding a config key

1. Extend the strict schema in `core/config.mjs` (unknown keys must stay rejected).
2. Resolve it through the documented order: repo override → profile → defaults.
3. Add it to the tables in [`configuration.md`](configuration.md) and to
   `config/factory.config.example.json` when it is user-facing.
4. Add a validation test (valid, invalid, and boundary cases) to `test/config.test.mjs`.

## Contributing

- Keep pull requests small and focused; the project is a thin layer over the `debate-review` and
  `delegate-skills` skills, so policy changes belong in this repo's config, not in the reviewed repo.
- All `gh` calls must go through `runGh`.
- Run `npm test` before opening a PR and paste the result in the description.
- Do not add external runtime npm dependencies; if a dependency seems necessary, open an issue first.

## License

MIT — see [`LICENSE`](../LICENSE). Copyright (c) 2026 Mohamed Alsayed (MohamedAlsayed334).

Upstream skills: [`debate-review`](https://github.com/amElnagdy/review-skills) and
[`delegate-skills`](https://github.com/amElnagdy/delegate-skills), both owned by
[@amElnagdy](https://github.com/amElnagdy), are distributed under their own licenses.
