# Task 02 — Core library + poller

Goal: `poll.mjs` run by a systemd timer reviews eligible PRs automatically using the config file. Everything is built in `core/` so task 03 reuses it.

## VERIFY FIRST
- Re-read AGENTS.md sections 4 and 5 (schema, state). Your code must match them exactly.
- `gh pr list --repo <test repo> --json number,url,headRefOid,isDraft,isCrossRepository,author,changedFiles,title --limit 1` must work. Paste output. A missing field = STOP.
- Read `docs/runner-setup.md` from task 01 for the script path and flags.

## Files
`core/config.mjs core/eligibility.mjs core/state.mjs core/runner.mjs core/review.mjs poller/poll.mjs config/factory.config.example.json systemd/debate-review-poller.service systemd/debate-review-poller.timer test/config.test.mjs test/eligibility.test.mjs test/state.test.mjs test/review.test.mjs`

## Exact module contracts
- `core/config.mjs`: `export function loadConfig(path)` reads+validates (AGENTS.md section 4), throws `Error` with message naming the bad field. `export function resolveRepo(config, 'owner/name')` returns `{repo, trigger, authors, profile (object, with name), limits:{maxChangedFiles,dailyLimit,debounceSec,maxAttempts,reviewTimeoutSec}, reviewScript, stateDir}` or `null` if the repo is not configured.
- `core/eligibility.mjs`: `export function checkEligible(pr, repoCfg)` PURE function. Returns `{ok:true}` or `{ok:false, reason}` with reason one of: `draft`, `fork`, `author-not-allowed`, `too-large`. Authors compared case-insensitively. `pr` has the gh fields from VERIFY FIRST (`author.login`).
- `core/state.mjs`: `claim(stateDir, repo, pr, sha, source)` -> `true` if it created the `.claim` file with flag `wx`, `false` if one exists and is not stale (pid alive); removes a stale claim and retakes it. `writeResult(...)`, `readResult(...)`, `countToday(stateDir, repo, now=new Date())` per AGENTS.md section 5, `release(...)` removes the claim.
- `core/runner.mjs`: `runReview({script, prUrl, mainLane, debateLane, env, dryRun, timeoutSec})` spawns `node script prUrl --main X --debate Y [--dry-run] --timeout N` with `detached:true`, returns `{promise, cancel()}`. `cancel()` kills the whole process group (`process.kill(-pid,'SIGTERM')`, then SIGKILL after 10 s). Promise resolves `{exitCode, signal, stdoutTail, stderrTail}` (tails = last 2000 chars). Child env = `process.env` + profile `env`.
- `core/review.mjs`: `export async function reviewIfEligible({config, repo, prNumber, source, dryRun=false, log})` does, in this order:
  1. `resolveRepo`; null => log + return `{outcome:'unconfigured'}`. If `trigger` does not allow `source` (poll allowed for `poll|both`; ci allowed for `ci|both`) => return `{outcome:'trigger-mismatch'}`.
  2. Fetch PR with `gh pr view <n> --repo <repo> --json number,url,headRefOid,isDraft,isCrossRepository,author,changedFiles,state`. Not open => `{outcome:'closed'}`.
  3. `checkEligible`; not ok => write result `skipped` with the reason, return it.
  4. Result already exists for this sha with status `done` or `skipped`, or `failed` with attempts >= maxAttempts => return `{outcome:'already-handled'}`.
  5. Debounce: `sha0 = head`; sleep `debounceSec`; re-fetch head; if changed, loop with the new sha (max 5 loops, then continue). `debounceSec` 0 skips this.
  6. `claim()`; false => `{outcome:'claimed-elsewhere'}`.
  7. `countToday >= dailyLimit` => release claim, write nothing, return `{outcome:'daily-limit'}` (a later tick retries tomorrow).
  8. `runReview`. While running, every 30 s re-fetch the head sha; if it changed: `cancel()`, write result `superseded`, release, return `{outcome:'superseded'}` (not counted as an attempt). Also on SIGINT/SIGTERM of this process: `cancel()`, release claim, exit.
  9. Exit code 0 => result `done`. Exit code 3 (already reviewed) => result `done` with reason `already-reviewed`. Dry run => never write `done`; release claim instead. Other => result `failed` with `attempts+1`, release the claim. A timeout => `failed`, reason `timeout`.
  10. After step 9, re-fetch the head; if changed, nothing else to do (next tick/CI handles it).
- `poller/poll.mjs`: loads config from `$FACTORY_CONFIG` or `./config/factory.config.json`; for each repo with trigger `poll|both` runs `gh pr list --repo R --state open --limit 50 --json number` and calls `reviewIfEligible` for each number with `source:'poll'`, sequentially. Supports `--dry-run`. A failing `gh pr list` is logged and skipped (never crashes). Exits 0 unless the config is invalid (exit 2).
- systemd: one-shot service + timer with `OnBootSec=1min`, `OnUnitInactiveSec=3min` (ticks never overlap). Paths use `YOUR_USER` placeholders, plus `Environment=FACTORY_CONFIG=...`.

## Tests (write first; use fake `gh` and fake `review-pr.mjs`)
Use a temp dir; put a fake `gh` script first on `PATH` that prints canned JSON; a fake review script that exits with a code from an env var. Required cases:
1. config: valid file loads; each rule in AGENTS.md section 4 has a failing-file test (secret-looking env key, same lane for both, unknown key, bad trigger, missing profile).
2. eligibility: draft, fork, author-not-allowed (case-insensitive), too-large, ok.
3. state: second `claim` for same sha returns false; stale claim (dead pid) is retaken; `countToday` ignores `skipped`/`superseded` and yesterday.
4. review: exit 0 => `done`; exit 3 => `done`/`already-reviewed`; exit 1 x `maxAttempts` => stops retrying; daily limit reached => no spawn; head changes mid-run => `superseded` and child gone; `trigger:'ci'` + `source:'poll'` => `trigger-mismatch`; two concurrent calls same sha => exactly one spawn.

## Acceptance checks
- `node --test test/` all pass (paste summary).
- `node poller/poll.mjs --dry-run` on the real VPS against the test repo prints a review and writes no `done` result (human watches).
- Run for real once on the test repo: exactly one review comment appears; run again: no second comment (paste both logs).
- `systemctl status debate-review-poller.timer` active after installing the unit files (ASK THE HUMAN to run the `sudo` commands; you do not use sudo).

## Do NOT
Add dependencies. Call GitHub APIs other than `gh pr list` / `gh pr view`. Review PRs in repos not in the config.
