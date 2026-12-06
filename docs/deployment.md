# Deployment

Back to [documentation index](USAGE.md) · Previous: [Configuration](configuration.md) ·
Next: [GitHub App identity](github-app.md)

Every repo has one trigger. This page installs the systemd timer and the CI workflow, explains
deduplication for `both`, and sets up the merge gate.

## Triggers

| Trigger | What runs it | Workflow file needed? |
| --- | --- | --- |
| `poll` | The systemd timer on the VPS. | No. |
| `ci` | A self-hosted GitHub Actions runner. | Yes, in each CI-enabled repo. |
| `both` | Both. Atomic claims prevent duplicate work. | Yes, in each CI-enabled repo. |

The poller ignores `ci`-only repos. CI ignores `poll`-only repos because `ci-run.mjs` passes
`source: "ci"` and the factory checks the configured trigger.

## Polling mode (`poll` and `both`)

Setup generates two units:

- `generated/systemd/debate-review-poller.service` — a `Type=oneshot` service that runs
  `poller/poll.mjs` as the setup user, with the factory directory as `WorkingDirectory`, the current
  `PATH`, and `FACTORY_CONFIG` set to the absolute config path.
- `generated/systemd/debate-review-poller.timer` — runs the service one minute after boot and then
  three minutes after the previous run becomes inactive.

Install and start them on the VPS:

```bash
sudo cp generated/systemd/debate-review-poller.service /etc/systemd/system/
sudo cp generated/systemd/debate-review-poller.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now debate-review-poller.timer
```

Useful commands:

```bash
systemctl status debate-review-poller.timer
systemctl status debate-review-poller.service
systemctl list-timers debate-review-poller.timer
journalctl -u debate-review-poller.service -f
sudo systemctl start debate-review-poller.service   # run one poll now
```

The service's `User=` is the OS user who ran setup. That user must be able to read the config
(`0600`), the global lane file, the installed skills, `gh` auth, and any `.pem` key, and must be able
to write `stateDir`. Running setup as a different user than the timer/runner is the most common
permissions mistake.

For host-mode reviewer provider keys, the generated service includes a commented `EnvironmentFile` line, for
example:

```ini
# EnvironmentFile=/home/<user>/.config/debate-review-factory.env
```

Create that file with `chmod 600` if your CLIs need environment-based credentials. Do not put those
keys in `profiles.*.env`; secret-looking keys are rejected there.

### Built-in watch mode (containers / no scheduler)

If `systemd` or `cron` is unavailable (for example, inside a minimal container or during local
development), use the built-in sequential watch loop:

```bash
npm run poll:watch                     # foreground loop every 180s (3m)
npm run poll -- --watch --interval 60  # custom interval (10–86400s)
npm run poll:watch:bg                  # detached background watcher (survives shell exit)
npm run poll:watch:status              # check if background watcher is running
npm run poll:watch:stop                # stop background watcher cleanly
```

- Cycles run sequentially (the next sleep starts *after* the current poll finishes, preventing overlap).
- `SIGINT` / `SIGTERM` stops the loop cleanly after any in-flight check or immediately if idle.
- `poll:watch:bg` writes `state/poll-watch.pid` and appends logs to `poller.log`.
- `--watch --dry-run` is allowed for terminal previews (since `--dry-run` does not write `.result.json`, eligible PRs are previewed each cycle).

### macOS and Windows (`poll` mode)

The Node.js scripts (`poller/poll.mjs`, `ci/ci-run.mjs`, `setup/wizard.mjs`) use Node built-ins and
run on Linux, macOS, and Windows, but **`systemd` is Linux-only**:

- **macOS:** Use a `launchd` LaunchAgent or `cron` (`*/3 * * * * cd /path/to/debate-review-factory && /usr/local/bin/node poller/poll.mjs`).
- **Windows:** Use **Task Scheduler** to run `node C:\path\to\debate-review-factory\poller\poll.mjs` every 3 minutes (or run inside **WSL2** with `systemd` enabled).
- **CI mode (`ci` / `both`):** GitHub's `actions/runner` service works natively on Linux, macOS, and Windows.

## CI mode (`ci` and `both`)

Setup generates `generated/debate-review.yml`. Copy it into **each CI-enabled repo** as
`.github/workflows/debate-review.yml`:

```bash
mkdir -p /path/to/repo/.github/workflows
cp generated/debate-review.yml /path/to/repo/.github/workflows/debate-review.yml
```

The generated workflow:

- runs on `pull_request` events `opened`, `synchronize`, `reopened`, and `ready_for_review`;
- has `concurrency` keyed by repository and PR number with `cancel-in-progress: true`;
- skips drafts and forks in the job condition;
- runs on the runner label chosen during setup (default `self-hosted`);
- passes `FACTORY_REPO`, `FACTORY_PR`, and the absolute `FACTORY_CONFIG` path as environment
  variables, then runs the absolute Node binary and `ci/ci-run.mjs`;
- deliberately keeps `${{ }}` expressions out of the shell `run:` block (they are resolved by GitHub in
  the `env:` block instead).

Register a **per-repo self-hosted runner** on the VPS as the same OS user. In the repo:
**Settings → Actions → Runners → New self-hosted runner**, then follow the downloaded runner's
`./config.sh` instructions. Run it interactively with `./run.sh`, or install it as a service with
`./svc.sh install` and `./svc.sh start`. If the VPS also runs the poller, use the same user for both.

`ci/ci-run.mjs`:

1. Resolves the repo from `--repo`, then `FACTORY_REPO`, then `GITHUB_REPOSITORY`, then
   `GITHUB_EVENT_PATH` (`repository.full_name`); resolves the PR from `--pr`, then `FACTORY_PR`, then
   `GITHUB_EVENT_PATH` (`pull_request.number`). `GITHUB_REPOSITORY` supplies only the repo, never the
   PR number.
2. Loads and validates the factory config.
3. Calls the same `reviewIfEligible` engine as the poller, with `source: "ci"`.
4. Exits `0` for normal outcomes (including skipped and already-handled), `1` for failed,
   dry-run-failed, or interrupted outcomes, and `2` for usage/config errors.

You can test CI mode manually without waiting for GitHub:

```bash
npm run ci -- --repo OWNER/REPO --pr 123 --dry-run
FACTORY_REPO=OWNER/REPO FACTORY_PR=123 npm run ci
```

The workflow does not use `actions/checkout`: `ci-run.mjs` uses `gh`/`git` and the factory config
directly, and host-mode `review-pr.mjs` prepares its own disposable checkout. The CI job only needs the
runner to reach the factory directory, skills, config, and GitHub.

If you move the factory, change the Node path, or use a different runner label, re-run setup or edit the
generated workflow; its paths are absolute.

## Both mode and deduplication

With `both`, CI provides fast feedback and the poller acts as a safety net. They can overlap for the
same PR and commit. The factory prevents duplicate reviews with an atomic per-head claim:

```text
<stateDir>/<owner>/<repo>/<pr>/<sha>.claim
<stateDir>/<owner>/<repo>/<pr>/<sha>.result.json
```

- The claim is created by writing a temporary file and publishing it with `linkSync` (or
  `open(..., "wx")` where hard links are not available). Only one process wins.
- A second poller or CI run sees the active claim and returns `claimed-elsewhere` without running the
  reviewers or posting anything.
- Terminal results (`done`, `skipped`, `superseded`, or `failed` at `maxAttempts`) block later runs for
  that head SHA.
- Failed runs below `maxAttempts` can be retried on a later poll/CI run.
- Claims whose recorded PID is dead are reclaimed; empty/corrupt claims are reclaimed after a short
  grace period.
- Release is token-checked, so a process cannot delete a claim it does not own.

For `both` to be effective, the poller and the CI runner must use the **same config file** (same
`stateDir`) and normally the same OS user. If they use different state directories or permission
boundaries, deduplication cannot work and you may get duplicate reviews.

Status and too-large comment posting use outbox flags in the result JSON (`statusPosted`,
`commentPosted`). If a status or comment call fails transiently, a later run reconciles it without
re-running the review.

### State directory layout and cleanup

Each PR's directory under `stateDir` contains:

```text
<stateDir>/<owner>/<repo>/<pr>/
├── <sha>.claim          # Active lock (PID, token, source); removed when the run finishes
├── <sha>.result.json    # Permanent record (done/skipped/failed/superseded, timestamps, outbox)
└── <sha>.run/           # Working artifacts written by the debate-review skill
    ├── run.json         # Consolidated stages, timings, final body, and inline comments
    ├── main/            # Main reviewer brief, events.jsonl, result.json, final.txt
    ├── debate/          # Debate reviewer brief, events.jsonl, result.json, final.txt
    └── final/           # Rebuttal/consensus pass (created only when findings exist)
```

If neither reviewer reports any findings, `debate-review` skips the final consensus call and builds `run.json` directly, so `final/` is absent on clean PRs.

- **Safe to delete**: `<sha>.run/` after a run finishes (debug artifacts only), or `<pr>/` for closed PRs (note: deleting `<sha>.result.json` removes dedup history and today's `dailyLimit` count for that head).
- **Do not delete**: `<sha>.claim` while a review is running (removing a live claim allows duplicate concurrent reviews).

## Merge gate

In the repository's branch ruleset (or branch protection rule) for `main`, add a required status check
named exactly:

```text
debate-review
```

The check is attached to the PR head SHA. A new commit gets a new check.

- With `identity.mode: "gh"`, the factory publishes a **GitHub Commit Status** with context
  `debate-review` via the Status API.
- With `identity.mode: "github-app"`, the factory publishes a **Check Run** named `debate-review` via the
  Checks API.

Both appear as `debate-review` in the ruleset's status-check picker. In `github-app` mode,
`too-large: warn` uses conclusion `neutral`, which satisfies the required check without blocking merge.
`too-large: block` and `onFindings: block` with P0/P1 use `failure`.

Suggested policy:

- Use `onFindings: "block"` if findings should prevent merging; use `"comment"` if the review is
  advisory.
- Use `onTooLarge: "warn"` if oversized PRs should be visibly flagged but not block; use `"block"` to
  force splitting.
- Keep `commentOnTooLarge: true` so authors know why the PR was skipped.

If the check never appears, verify that a real (non-dry-run) run happened for the current head SHA, that
the repo has the correct config, and that the App has Checks write permission (in `github-app` mode).

Next: [GitHub App identity](github-app.md) or [Docker isolation](docker.md).
