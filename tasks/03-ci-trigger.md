# Task 03 — CI trigger (GitHub Actions starts the review on the VPS)

Goal: opening or updating a PR in a repo with trigger `ci` or `both` starts the review within seconds, using the same `reviewIfEligible` as the poller. No public URL: the VPS runner connects OUT to GitHub.

## Facts you must respect
- Personal GitHub accounts can only register self-hosted runners per REPOSITORY (not per account). Each CI-enabled repo needs its own runner instance on the VPS. Document this clearly; polling has no such cost.
- The runner executes workflow steps on the VPS, so the workflow must never run PR code and must never trust event data.
- Use `pull_request_target` (the workflow file is taken from the default branch, so a PR cannot edit its own workflow). Do not check out the PR code in the workflow.
- Private repos only.

## VERIFY FIRST
- Task 02 acceptance passed (its report exists).
- `gh api repos/<test repo> --jq .private` prints `true`, else STOP.
- ASK THE HUMAN: Settings > Actions > General of the FACTORY repo > "Access": allow other repositories owned by the user to use its workflows. Wait for confirmation.

## Files
`.github/workflows/review.yml`, `templates/caller-workflow.yml`, `ci/ci-run.mjs`, `docs/runner-setup.md` (append a "CI runner" section), `test/ci-run.test.mjs`

## `.github/workflows/review.yml` — copy EXACTLY
```yaml
name: debate-review-reusable
on:
  workflow_call:
    inputs:
      pr_number:
        required: true
        type: number
permissions:
  contents: read
jobs:
  review:
    runs-on: [self-hosted, linux, debate-review]
    timeout-minutes: 60
    steps:
      - name: Start review on the VPS
        env:
          REPO: ${{ github.repository }}
          PR_NUMBER: ${{ inputs.pr_number }}
        run: node "${FACTORY_DIR:?FACTORY_DIR missing in runner .env}/ci/ci-run.mjs" --repo "$REPO" --pr "$PR_NUMBER"
```
## `templates/caller-workflow.yml` — copy EXACTLY (this file is added to each reviewed repo as `.github/workflows/debate-review.yml`; it has NO options)
```yaml
name: debate-review
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
concurrency:
  group: debate-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  review:
    if: github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository
    uses: MohamedAlsayed334/debate-review-factory/.github/workflows/review.yml@main
    with:
      pr_number: ${{ github.event.pull_request.number }}
```
## `ci/ci-run.mjs`
Parse `--repo owner/name --pr <integer>`. Validate: repo regex from AGENTS.md section 4, pr matches `^[0-9]+$`, else exit 2. Load config like the poller. Call `reviewIfEligible({source:'ci', ...})`. It re-fetches and re-checks everything itself (never trusts the workflow). Exit 0 for every outcome except an invalid config/args (exit 2) or an unexpected crash (exit 1). On SIGINT/SIGTERM (GitHub cancel) the core's handler kills the review and releases the claim.

## `docs/runner-setup.md` — "CI runner" section (instructions FOR THE HUMAN; you cannot do these)
Per CI repo: (1) create Linux user `ghrunner` once (no sudo, no docker group); (2) as `ghrunner`: download the Actions runner into `~/runners/<owner>__<repo>/`; (3) the human gets the registration token (needs repo ADMIN, so it is the owner, not the VPS account): `gh api -X POST repos/OWNER/REPO/actions/runners/registration-token --jq .token`; (4) `./config.sh --url https://github.com/OWNER/REPO --token <TOKEN> --labels debate-review --unattended`; (5) add `FACTORY_DIR=/abs/path/to/debate-review-factory` as a line in the runner's `.env` file; (6) install it as a service with `sudo ./svc.sh install ghrunner && sudo ./svc.sh start`; (7) copy `templates/caller-workflow.yml` into the repo as `.github/workflows/debate-review.yml` via a PR the owner merges.
IMPORTANT in the doc: `ghrunner` must be able to read the factory config and write the state dir, and must have `gh` authenticated (`gh auth login` as that Linux user) — otherwise every run fails.

## Tests
`ci-run.test.mjs`: bad repo string => exit 2; `--pr "1; rm -rf /"` => exit 2; unknown repo in config => exit 0 with `unconfigured` logged; valid args with fake gh/review => one review spawned. Plus a dedupe test: call poll-path and ci-path for the same sha concurrently => exactly one spawn.

## Acceptance checks
- `node --test test/` passes.
- `grep -n '\${{' .github/workflows/review.yml` shows `${{` ONLY in `env:` blocks, never inside a `run:` line.
- Human set up ONE runner for the test repo and added the caller workflow. Open a new PR from a branch of the same repo: the Actions run appears on the VPS and exactly one review is posted. Paste the Actions run URL and the PR comment URL.
- With trigger `both`, push another commit: still exactly one review for that commit (poller + CI both fire).
- A PR from a fork or a draft PR starts no job (human checks the Actions tab).

## Do NOT
Use `pull_request` instead of `pull_request_target`. Add `actions/checkout`. Use `${{ }}` inside `run:`. Add any input to the workflow other than `pr_number`.
