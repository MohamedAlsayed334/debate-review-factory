# debate-review-factory — Plan & Architecture

Automated two-model PR review service built around [`debate-review`](https://github.com/amElnagdy/review-skills) and [`delegate-skills`](https://github.com/amElnagdy/delegate-skills). Portable across any Linux VPS or local machine.

## Architecture

```
GitHub PR event ──(ci/ci-run.mjs on self-hosted runner)──┐
                                                         ├─▶ core/review.mjs (reviewIfEligible)
VPS systemd timer ──(poller/poll.mjs every 3 min)────────┘     ├─ core/eligibility.mjs (draft, fork, authors, maxChangedFiles)
                                                               ├─ core/state.mjs (atomic linkSync .claim + .result.json + dailyLimit)
                                                               ├─ debounce + 30s mid-run head/state cancel watchdog
                                                               ├─ host mode:   core/runner.mjs -> review-pr.mjs --main-lane X --debate-lane Y
                                                               ├─ docker mode: core/sandbox.mjs -> review-pr.mjs --local inside a container
                                                               └─ core/status.mjs -> GitHub Commit Status (`gh`) or Check Runs (`github-app`)
```

All policy and config live **only** in `config/factory.config.json` on the host running the factory — never inside the reviewed PR repository.

## Implemented Scope

1. **Portable Bootstrap (`bootstrap/install.mjs`, `core/skills.mjs`)**
   - Checks Node >= 18, `git`, `gh`.
   - Installs `amElnagdy/review-skills` (`debate-review`) and `amElnagdy/delegate-skills` globally if missing.
   - Discovers installed read-only reviewer CLIs (`opencode`, `agy`, `claude`, `codex`, etc.) and validates configured lanes.

2. **Core Engine & Safety (`core/`)**
   - `config.mjs`: validates `schemaVersion: 1`, named `profiles` (any two distinct lanes — including two `opencode` models), `onFindings` (`comment` | `block`), `onTooLarge` (`warn` | `block`, independent of `onFindings`), `commentOnTooLarge`, per-repo `trigger` (`poll` | `ci` | `both`), `authors` allowlist, limits, and `identity` (`gh` | `github-app`).
   - `state.mjs`: POSIX atomic `linkSync` claim locks (`<stateDir>/<owner>/<repo>/<pr>/`), token-checked `release`, stale dead-PID reclaim, UTC daily review counter, and corrupt JSON quarantine.
   - `status.mjs`: parses `run.json` counts (`P0`/`P1`/`P2`), reconciles failed status/comment posts via outbox flags, sets `neutral` Check Runs (`github-app`) or `success` (`gh`) on `too-large: warn`, `failure` on `too-large: block`, and posts one deduplicated PR comment advising to split oversized PRs.

3. **Triggers (`poller/poll.mjs`, `ci/ci-run.mjs`)**
   - **Polling (`poll` / `both`)**: paginated open PR scan + `systemd` oneshot service & 3-minute timer.
   - **CI (`ci` / `both`)**: direct runner entrypoint (`FACTORY_REPO` / `FACTORY_PR` / `GITHUB_EVENT_PATH`) with `concurrency: cancel-in-progress` and zero `${{ }}` inside shell `run:` commands.

4. **Optional GitHub App Auth (`core/app-token.mjs`)**
   - RS256 JWT + cached installation token with auto-refresh before publish and ephemeral `GIT_CONFIG_COUNT` git credential wiring.

5. **Optional Docker Isolation (`core/sandbox.mjs`, `Dockerfile`)**
   - `defaults.sandbox: { mode: "host" | "docker", image?, network?, extraMounts? }`; omitted keeps the existing host behavior (`{ mode: "host" }`).
   - In `docker` mode the **host** creates a disposable PR-head worktree (host `git`/`gh` auth, base SHA available, agent config stripped) and mounts it read-only at `/work`.
   - The container runs `review-pr.mjs --local --repo-dir /work --base <baseSha>` with no `gh` CLI, no GitHub token, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, and a writable tmpfs at `/tmp`; only the run's `out/` directory is writable.
   - `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CONFIG`, and GitHub credential env vars are removed before spawning Docker, so no GitHub token ever enters the container.
   - The host reads the sandboxed `run.json` and posts one `COMMENT` review via `gh api repos/<owner>/<repo>/pulls/<n>/reviews`; `--dry-run` prints the body and inline comments instead. Host deduplication checks `<!-- debate-review head=<sha>` before posting.
   - `Dockerfile` is a minimal non-root `node:24-slim` image with `git` and the `debate-review`/`delegate-skills` skills, deliberately without `gh` or tokens.

6. **Interactive Setup Wizard (`setup/wizard.mjs`, `setup/ui.mjs`, `setup/lib.mjs`)**
   - Arrow-key & live-searchable menus for CLIs/models/repos, checkbox multi-select for repos, dial dropdowns, lane validation via `review-pr.mjs --check`, and deployment output (`generated/systemd/*`, `generated/debate-review.yml`).

## Remaining / Optional Next Improvements
- Real VPS deployment check (`sudo systemctl enable --now debate-review-poller.timer` and/or registering a self-hosted GitHub Actions runner on CI-enabled repos).
- Future phase: optional **`block+fix`** workflow (apply fixes on a branch after findings) — Docker isolation and comment-only/blocking statuses are already implemented.
