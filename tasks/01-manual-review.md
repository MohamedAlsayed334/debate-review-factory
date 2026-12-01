# Task 01 — Prove the review works by hand (no automation code)

Goal: on the VPS, `review-pr.mjs` produces a real review with two different agents. This task writes documentation only.

## Prereq
Task 00 done. A test repo with one open PR exists and the VPS account is a collaborator on it. ASK THE HUMAN for `owner/repo` and the PR number of that test PR.

## Steps (run them, paste real output into the report)
1. Install skills (use the agent flags the installer offers; global install): 
   `npx skills add amElnagdy/review-skills` and `npx skills add amElnagdy/delegate-skills`
2. FIND the script: `find ~ -path '*debate-review/scripts/review-pr.mjs' 2>/dev/null` — record the ABSOLUTE path. Zero results = STOP.
3. `node <that path> --help` — record the FULL flag list and exit codes. REQUIRED to be listed: `--main`, `--debate`, `--dry-run`, `--local`, `--check`, `--timeout`. Any missing = STOP.
4. Read `delegate-setup/SKILL.md` and its `references/schema.md` (find them next to the installed skills with `find ~ -path '*delegate-setup/SKILL.md'`). Record in the report: where lane config is stored (global path) and the lane field names.
5. Create two lanes through the DELEGATE-SETUP skill's own scripts/dialogue (never hand-write the config file): `review-main` on `agy`, `review-debate` on `opencode` with an explicit model. delegate-setup writes only after human approval: ASK THE HUMAN to approve the shown configuration. Which model for OpenCode: ASK THE HUMAN.
6. `node <path> --check` — must pass for both reviewers.
7. `node <path> <owner/repo PR url> --dry-run` — nothing is posted. Save the printed review in the report.
8. Record the cache directory the run created: `ls -R ~/.cache/debate-review/ | head -50`. Copy ONE example set of the three JSON result documents into `test/fixtures/review-run-example/` (remove anything secret). Task 04 needs these.
9. OPTIONAL (only if the human wants one tool under two subscriptions): test whether `HOME=/some/other/dir <cli> ...` keeps a separate login. Record yes/no. Do not assume.

## Files
`docs/runner-setup.md` (create now: record the script path, flag list, lane config location, lane names, chosen models), `test/fixtures/review-run-example/*`, `reports/01-done.md`

## Acceptance checks
- `--check` exit code 0 (paste).
- A `--dry-run` review text exists in the report and the human read it and said it is sensible.
- `docs/runner-setup.md` contains the absolute script path and the full `--help` output.
- Fixture folder contains 3 JSON files.

## Do NOT
Post a real review. Use `--force`. Write lane config by hand. Create any `core/` code.
