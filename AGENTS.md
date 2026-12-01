# AGENTS.md — READ ALL OF THIS BEFORE ANY ACTION

You are implementing `debate-review-factory`. Follow this file literally. Do not be creative. Do not skip. Do not merge steps.

## 0. What this system is
A service on a VPS that automatically runs a two-model "debate review" (the `debate-review` skill from github.com/amElnagdy/review-skills, script `review-pr.mjs`) on eligible GitHub pull requests. It is started by a poller (timer), by GitHub Actions through a self-hosted runner (CI), or both, chosen per repo. Settings are chosen through an interactive setup wizard and stored in ONE config file on the VPS.
You do NOT re-implement the debate. You call `review-pr.mjs`.

## 1. Operating protocol (rules you must obey)
1. Work on ONE task file at a time, in numeric order (`tasks/00-...` then `01-...`). Never start task N+1 until every acceptance check of task N passed AND `reports/NN-done.md` exists.
2. VERIFY FIRST: each task has a "VERIFY FIRST" section. Run every command in it and paste the real output into the report. Never assume what a tool, flag, file format or path is. If reality differs from this plan, STOP and report (see rule 4).
3. FILES: create or edit ONLY the files listed in the task's "Files" section. If you think another file must change, STOP and report.
4. FAILURE PROTOCOL: if an acceptance check fails, fix and re-run. You may retry at most 2 times (3 attempts total). Each retry must change something and you must write what you changed. After the 3rd failed attempt: STOP, write `reports/NN-blocked.md` using the template in section 6, do not start anything else, do not "work around" the failure, do not weaken any security rule to make a check pass.
5. TESTS FIRST for code tasks: write the tests from the task file, watch them fail, then implement.
6. STACK: Node.js 18+, ES modules (`.mjs`), tests with `node --test`, NO npm dependencies unless the task explicitly allows one. No TypeScript, no build step.
7. GIT: work on branch `task/NN-<name>`. One commit per task, message `task NN: <title>`. Open a pull request into `main`. NEVER merge, approve, force-push, or push to `main`.
8. SECURITY (never break, even if a test would pass):
   - Never write a token, key, password or secret into any file in this repo, any log, or any report.
   - Config and state are read ONLY from paths on the VPS filesystem. Never read settings from a reviewed repository.
   - Never interpolate `${{ ... }}` values into a shell command in a workflow. Pass them through `env:` and use `"$VAR"`.
   - Never mount the Docker socket, never run containers with `--privileged`.
   - Never pass `--force` to `review-pr.mjs`.
   - Never run code that comes from a reviewed PR.
   - Do not run a real (posting) review on any repo that is not listed in the task.
9. SCOPE: do not add features, flags, options, refactors, comments-about-the-future, or "nice to have" code. If the task does not say it, do not build it.
10. When a task says "ASK THE HUMAN", stop and wait. Do not guess the answer.

## 2. Decisions already made (do NOT re-decide)
| Topic | Decision |
|---|---|
| Triggers | Per repo: `poll`, `ci`, or `both`. Poll and CI share one dedupe mechanism so a commit is reviewed once. |
| Models | NOT hardcoded. A profile = named pair of delegate lanes (main, debate). Reviewer agents must support read-only runs. |
| Config | One JSON file on the VPS. Never in a reviewed repo. Profiles, not git branches. |
| Who may open PRs | Per-repo `authors` list (GitHub logins). |
| On findings | Per profile `onFindings`: `comment` or `block`. (`block+fix` is NOT built.) |
| Limits | Per repo, with defaults: `maxChangedFiles` 150, `dailyLimit` 10 reviews/repo/UTC-day, `debounceSec` 120, `maxAttempts` 3. |
| New commit during review | Debounce, then keep only the newest: kill the running review, do not count it, review the new head. |
| Editing a shared profile | Wizard asks each time: change for all repos using it (list them first) OR only this repo (creates a copy). |
| Setup UX | Interactive menu wizard like `npx skills add` (arrow keys, space to toggle). |
| Identity | Phase 1-6: the VPS GitHub account via `gh`. GitHub App only in task 07. |
| Merge gate | GitHub COMMIT STATUS (context `debate-review`), not Checks API (needs a GitHub App). |

## 3. Repo layout (create exactly this, nothing else)
```
AGENTS.md
README.md                      (task 00)
package.json                   (task 00; no dependencies; "type": "module")
core/config.mjs                (task 02)
core/eligibility.mjs           (task 02)
core/state.mjs                 (task 02)
core/runner.mjs                (task 02)
core/review.mjs                (task 02)
core/status.mjs                (task 04)
core/app-token.mjs             (task 07)
poller/poll.mjs                (task 02)
ci/ci-run.mjs                  (task 03)
setup/factory-setup.mjs        (task 05)
setup/lib/*.mjs                (task 05)
templates/caller-workflow.yml  (task 03)
.github/workflows/review.yml   (task 03)
systemd/*.service|*.timer      (task 02)
config/factory.config.example.json   (task 02)
test/*.test.mjs  test/fixtures/**    (every code task)
docs/plan.md  docs/runner-setup.md  docs/owner-checklist.md
reports/                       (your reports)
tasks/                         (these files)
```
`config/factory.config.json` (the real one) is git-ignored and lives on the VPS only.

## 4. Config schema (schemaVersion 1) — `config/factory.config.json`
```json
{
  "schemaVersion": 1,
  "defaults": {
    "reviewScript": "/abs/path/to/review-pr.mjs",
    "stateDir": "/abs/path/to/state",
    "maxChangedFiles": 150, "dailyLimit": 10, "debounceSec": 120,
    "maxAttempts": 3, "reviewTimeoutSec": 2700
  },
  "profiles": {
    "free-cheap": {
      "main":   { "lane": "review-main",   "agent": "agy" },
      "debate": { "lane": "review-debate", "agent": "opencode" },
      "env": {},
      "onFindings": "comment"
    }
  },
  "repos": {
    "OWNER/REPO": {
      "profile": "free-cheap", "trigger": "both",
      "authors": ["github-login-1", "vps-account-login"]
    }
  }
}
```
Validation rules (core/config.mjs must enforce, each with a clear error message naming the field):
- `schemaVersion` must be `1`. `reviewScript` and `stateDir` absolute paths.
- Integers: `maxChangedFiles` 1..5000, `dailyLimit` 1..1000, `debounceSec` 0..3600, `maxAttempts` 1..10, `reviewTimeoutSec` 60..14400.
- Profile name regex `^[a-z0-9][a-z0-9-]{0,40}$`. `onFindings` in `comment|block`. `main.lane`, `debate.lane` non-empty strings; `main.lane !== debate.lane`. `env`: object of string->string; any key matching `/TOKEN|SECRET|PASSWORD|API_?KEY/i` is REJECTED (no secrets in config).
- Repo key regex `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`. `profile` must exist. `trigger` in `poll|ci|both`. `authors` non-empty array of non-empty strings.
- A repo may override any numeric default by naming it. Resolved repo config = defaults overlaid by repo values.
- Unknown keys anywhere are errors.

## 5. State layout — under `defaults.stateDir`
```
<owner>__<repo>/<pr>/<headSha>.claim        created with exclusive flag 'wx' = the atomic "I am reviewing this commit" lock
<owner>__<repo>/<pr>/<headSha>.result.json  { status: done|failed|skipped|superseded, attempts, reason, finishedAt }
```
`.claim` JSON: `{ pid, startedAt (ISO UTC), source: "poll"|"ci" }`. A claim whose pid is not alive and has no result is STALE and may be removed and retaken.
Daily count for a repo = number of claims whose `startedAt` is today (UTC) and whose result is not `skipped` or `superseded`.

## 6. Report templates
`reports/NN-done.md`: task title; list of files created; for each VERIFY FIRST command: command + real output (secrets removed); for each acceptance check: command + real output + PASS; commit hash; PR URL.
`reports/NN-blocked.md`: task title; the failing check; the 3 attempts, each with what was changed and the real output; your best guess of the cause (label it "guess"); what you need from the human.

## 7. Known unknowns (never assume; verify in the named task)
- Where `npx skills add` installed `review-pr.mjs` (task 01).
- Exact flags and exit codes of `review-pr.mjs` (task 01, `--help`).
- Format of delegate lane config and whether `--main` / `--debate` accept lane names (task 01).
- JSON schema of the review result files in `~/.cache/debate-review/...` (task 04).
- Output shape of delegate-setup `discover.mjs` (task 05).
- Whether one CLI can run under different subscriptions with a separate HOME (task 01 optional check).

## 8. Task index
00 foundation · 01 manual review works · 02 core + poller · 03 CI trigger · 04 merge-gate status · 05 setup wizard · 06 Docker isolation (SPIKE) · 07 GitHub App identity
