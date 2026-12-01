# debate-review-factory: plan v2

Goal: every eligible PR on my repos gets a two-model debate review automatically (VPS), triggered by polling, by CI, or both, configured per repo through an interactive setup.

## Architecture
```
GitHub PR event ──(CI: self-hosted runner on VPS)──┐
                                                   ├─> core.reviewIfEligible(repo, pr)
VPS timer ──(poll every 3 min)─────────────────────┘        │
                                                            ├─ filters (draft, fork, authors, size, daily cap)
                                                            ├─ state (repo#pr@sha) -> never review a commit twice
                                                            ├─ debounce + cancel stale review on new commit
                                                            └─ run review-pr.mjs --main <lane> --debate <lane>
                                                               then apply onFindings policy (comment | block)
```
Config lives ONLY in this repo / on the VPS, never in the reviewed repo (a PR must not be able to loosen its own filters).

## Layout
```
core/       filters, state, runner (shared by poll and CI)
poller/     poll.mjs  (thin wrapper over core)
ci/         ci-run.mjs (thin wrapper over core)
setup/      interactive wizard
config/     factory.config.json (written by the wizard)
.github/workflows/review.yml   reusable workflow
docs/
```

## Config model: profiles, not branches
```json
{
  "defaults": { "maxChangedFiles": 150, "dailyLimit": 10, "debounceSec": 120, "maxAttempts": 3 },
  "profiles": {
    "free-cheap": { "main": "review-main", "debate": "review-debate", "env": {}, "onFindings": "comment" },
    "strict":     { "main": "review-main", "debate": "review-debate", "env": {}, "onFindings": "block" }
  },
  "repos": {
    "OWNER/REPO": { "profile": "free-cheap", "trigger": "both", "authors": ["me", "vps-account"] }
  }
}
```
- `main` / `debate` = delegate lane names, passed as `--main` / `--debate` (override per run).
- `env` = per-profile environment, e.g. a separate HOME so one CLI can run under a different subscription (to verify per CLI in phase 1).
- `onFindings`: `comment`, `block` now; `block+fix` only later, after weeks of trusting the reviews.
- `trigger`: `poll` | `ci` | `both`. Per-repo values override `defaults`.

## Setup wizard (like `npx skills add`)
1. Scope: global defaults, or one repo.
2. Pick repo(s) from `gh repo list` or type them.
3. Profile: choose existing or create (main lane, debate lane, env).
4. Trigger: poll / ci / both.
5. Authors allowed (handles; VPS account suggested).
6. onFindings: comment / block.
7. Limits: max changed files (default 150), daily reviews (default 10), debounce (default 120 s).
8. Show the full config diff, write only after confirmation.
9. If trigger includes ci: print (or open a PR with) the 10-line caller workflow for that repo.

## New commits during a review
Recommended rule: debounce, then keep only the newest.
- Wait `debounceSec` of quiet after the last push before starting.
- If a new commit lands mid-review, kill the running review and review the new head. A review of an old commit wastes quota and posts stale comments.
- Reviews post only at the end of pass 3, so killing earlier posts nothing.
- CI mode: workflow `concurrency` group per PR with cancel-in-progress. Poll mode: per-PR lock plus head-sha check before and after.

## Phases (each has a done-when)
| # | Phase | Done when |
|---|-------|-----------|
| 0 | Repo pushed, VPS account collaborator (Write), `main` protected by ruleset, `gh` logged in on VPS | VPS account can comment on a test PR |
| 1 | Reviewer CLIs logged in, lanes created, `review-pr.mjs --check` passes, one `--dry-run` | A sensible review printed in terminal; env-per-subscription tested |
| 2 | core + config + poller on systemd timer | New PR reviewed within ~3 min, hands off |
| 3 | Self-hosted runner (own unprivileged user) + reusable workflow + dedupe | PR open starts review in seconds; `both` posts exactly one review |
| 4 | Required status check from the review JSON (green / red on P0-P1 / neutral on huge PRs) | Merge button blocked on a bad PR |
| 5 | Setup wizard | Adding a repo needs no hand-editing |
| 6 | Docker per pass, no GitHub token inside | Posting happens outside the container |
| 7 | GitHub App identity | Reviews appear as a bot |
| later | `block+fix` agent loop | Only after the reviews are trusted |

## Risks
- OpenCode relay has no recorded end-to-end run: phase 1 may need a different second lane.
- Self-hosted runner executes PR-triggered code on the VPS: private repos only, same-repo and trusted-author filters are mandatory, runner under its own user.
- VPS account needs a broad classic token until phase 7.
- Reviews can take up to 30 min; timeouts and debounce are set for that.
- Free-model quality varies by day; the system does not handle model rate limits (decision: I stop the workflow myself).
