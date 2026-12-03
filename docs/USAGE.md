# debate-review-factory — Usage Guide

`debate-review-factory` runs two reviewer CLIs/models in a main-vs-debate loop over a pull request, posts one consolidated review, and publishes a `debate-review` status that can gate merging. It is designed to run on a Linux VPS or any machine you control, either on a timer, on a self-hosted GitHub Actions runner, or both.

- Configuration lives only in the factory's own `config/factory.config.json` on the host. Reviewed repositories never carry the factory's policy.
- Reviewer definitions ("lanes") live in `~/.config/delegate-skills/config.json` so `review-pr.mjs` can use them while cloning any target repository.
- The factory never edits, approves, or requests changes on a PR. It comments and sets status.

For architecture details, see [`plan.md`](plan.md).

## Contents

- [Prerequisites](#prerequisites)
- [Quick start](#quick-start)
- [Choosing reviewers and profiles](#choosing-reviewers-and-profiles)
- [Triggers and deployment](#triggers-and-deployment)
- [Merge gate: require the `debate-review` check](#merge-gate-require-the-debate-review-check)
- [Optional GitHub App identity](#optional-github-app-identity)
- [Optional Docker isolation](#optional-docker-isolation)
- [Full config reference](#full-config-reference)
- [Commands and environment variables](#commands-and-environment-variables)
- [Troubleshooting](#troubleshooting)

## Prerequisites

- Node.js **>= 18** (`node --version`).
- `git` and the GitHub CLI `gh`.
- `gh auth status` succeeds, or you plan to use `identity.mode: "github-app"`.
- At least two **read-only-capable** reviewer CLIs installed and logged in, for example `opencode`, `agy`, `claude`, `codex`, `copilot`, `grok`, or `pi`. The setup wizard only offers CLIs that advertise a read-only mode.
- Optional: Docker, if you want `defaults.sandbox.mode: "docker"`.
- A dedicated OS user on the VPS. Run setup, the systemd timer, and the self-hosted runner as the **same user** so they share `~/.agents/skills`, `~/.config/delegate-skills`, `gh` auth, the config file, and the state directory.

Do not run `npm run setup` with `sudo`. The generated systemd unit uses the user who ran setup, and files are written with user-only permissions.

## Quick start

### 1. Run the setup wizard

```bash
git clone <this-repo>
cd debate-review-factory
npm run setup
```

`npm run setup` is interactive and does the following, in order:

1. **Bootstraps the host.** Unless you pass `--skip-bootstrap`, it runs `bootstrap/install.mjs`, which:
   - checks Node.js >= 18, `git`, and `gh`;
   - installs the `debate-review` skill from `amElnagdy/review-skills` and the `delegate-skills` suite from `amElnagdy/delegate-skills` globally if they are missing, using `npx skills add`;
   - discovers installed reviewer CLIs and their models;
   - loads configured delegate lanes;
   - validates an existing factory config and confirms every profile references a configured lane.
2. **Discovers read-only reviewer CLIs.** It keeps only CLIs whose discovery report includes `readOnly`.
3. **Loads global lanes.** It reads only the global `~/.config/delegate-skills/config.json` (or `$XDG_CONFIG_HOME/delegate-skills/config.json`). Repository-local `.delegate/config.json` files are intentionally ignored.
4. **Asks for identity.** `gh` CLI account (default) or an optional GitHub App.
5. **Creates profiles.** For each profile you pick or create a main lane and a debate lane, optional model/effort/variant dials, `onFindings`, `onTooLarge`, whether to post the too-large split-advice comment, and the optional `contested`/`minConfidence` policy. It offers to run `review-pr.mjs --check` to test both lanes.
6. **Configures repositories.** It lists repos with `gh repo list`, lets you multi-select, assigns a profile, trigger (`poll`, `ci`, or `both`), allowed authors, and `maxChangedFiles`. If any repo uses CI, it also asks for the self-hosted runner label.
7. **Saves the factory config.** It writes `config/factory.config.json` by default, with mode `0600`. An existing config is validated first and can be edited or replaced after confirmation. Use `--config <path>` or `FACTORY_CONFIG` to choose another path.
8. **Generates deployment files.** For poll/both repos it writes `generated/systemd/debate-review-poller.service` and `.timer`. For ci/both repos it writes `generated/debate-review.yml`. It then prints the exact next commands.

Lane definitions are saved through `delegate-setup` into the **global** `~/.config/delegate-skills/config.json`. The factory config stores only lane names (`review-main`, `review-debate`, or whatever you chose). That separation is what lets `review-pr.mjs` resolve the same lanes in any cloned repo.

What setup writes:

| Path | Purpose |
| --- | --- |
| `config/factory.config.json` | Factory policy: defaults, identity, profiles, repos. Mode `0600`; gitignored. |
| `~/.config/delegate-skills/config.json` | Global lane definitions used by `review-pr.mjs`. |
| `generated/systemd/debate-review-poller.service` | systemd oneshot poller unit (poll/both only). |
| `generated/systemd/debate-review-poller.timer` | 3-minute poller timer (poll/both only). |
| `generated/debate-review.yml` | Ready-to-copy CI workflow (ci/both only). |
| `state/` | Claims, result JSON, and daily counters. Directories request mode `0700`; gitignored. Default is `<project>/state`. |

All of these paths are relative to the directory where you run setup, except the global lanes file. Do not move the factory after generating systemd/CI files without regenerating them: the generated files contain absolute paths.

### 2. Preview with `--dry-run`, then run for real

```bash
npm run poll -- --dry-run   # preview only: posts nothing
npm run poll                # real run: posts reviews and statuses on GitHub
```

`npm run poll -- --dry-run`:

- fetches open PRs and evaluates eligibility;
- runs the reviewers with dry-run semantics (host mode) or runs the sandbox and prints the resulting review (Docker mode);
- prints review bodies and inline comments to the terminal;
- **does not** post a review, status, or too-large comment;
- **does not** create a claim or result, enforce `dailyLimit`, or wait for `debounceSec`.

`npm run poll` is the real run. It claims each eligible head SHA, runs the review, posts one PR review, publishes the `debate-review` status (and the deduplicated split-advice comment when configured), and records state so the same head is not reviewed twice.

**Why the `--`?** `npm run <script> -- <args>` is npm's documented way to forward arguments to the script rather than let npm interpret them. `npm run poll -- --dry-run` reliably passes `--dry-run` to `poller/poll.mjs`; without the separator, npm can consume the flag itself depending on the npm version. The same pattern applies to every documented script flag, for example `npm run ci -- --repo OWNER/REPO --pr 123 --dry-run`.

### Manual bootstrap instead of the wizard

```bash
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
chmod 600 config/factory.config.json
# ensure your lane names exist in ~/.config/delegate-skills/config.json,
# then edit profiles, repos, and authors in config/factory.config.json
npm run poll -- --dry-run
```

Useful bootstrap checks:

```bash
npm run bootstrap -- --check-only
npm run bootstrap -- --update
npm run bootstrap -- --check-only --config /path/to/factory.config.json
```

`--check-only` verifies skills, CLIs, and config without installing anything. `--update` reinstalls/updates the skills.

### Check both lanes before a PR waits on them

```bash
npm run check
npm run check -- --profile strict
npm run check -- --main-lane review-main --debate-lane review-debate
```

`npm run check` runs the installed skill's own `review-pr.mjs --check` once per configured profile (or one profile with `--profile`), streams its output live, and exits non-zero if any lane fails. The skill starts each reviewer on a one-line read-only brief and owns the same-implementer warning; the factory prints that output unchanged and never re-detects reviewer identity itself. Pass `--main-lane`/`--debate-lane` to check a pair without reading the factory config.

## Choosing reviewers and profiles

### Lanes: any two read-only reviewers

A lane is a named reviewer configuration in `~/.config/delegate-skills/config.json`. The setup wizard creates lanes through `delegate-setup`, so the file is normally managed for you. A minimal shape looks like:

```json
{
  "version": "delegate-fleet.v1",
  "lanes": {
    "review-main": {
      "implementer": "opencode",
      "model": "opencode/big-pickle"
    },
    "review-debate": {
      "implementer": "opencode",
      "model": "opencode/deepseek-v4.1-flash-free"
    }
  }
}
```

You can use **any two lanes**, including:

- two different models from the same CLI, e.g. `opencode` vs `opencode`;
- different CLIs, e.g. `agy` + `opencode`, `claude` + `codex`, `copilot` + `grok`;
- lanes with different effort/variant dials, when the CLI supports them.

The two lane **names** in a profile must be different (`mainLane !== debateLane`). The underlying model or implementer may be the same, though two genuinely different reviewers make the debate more useful. The installed skill decides whether to warn about a duplicate reviewer; `npm run check` prints that warning unchanged. If the installed skill is model-aware, two different models on one implementer are a valid pair.

`npm run bootstrap` verifies that every lane referenced by a profile exists in the global lane map. Core config validation does not read the global lane file, so a config can be syntactically valid while referencing a lane that is not installed; bootstrap catches that.

### Profiles

A profile bundles the lane pair and policy. Profile names must match `^[a-z0-9][a-z0-9-]{0,40}$`.

```json
"profiles": {
  "default": {
    "mainLane": "review-main",
    "debateLane": "review-debate",
    "env": {},
    "onFindings": "comment",
    "onTooLarge": "warn",
    "commentOnTooLarge": true
  },
  "strict": {
    "mainLane": "review-main",
    "debateLane": "review-debate",
    "env": {},
    "onFindings": "block",
    "onTooLarge": "block",
    "commentOnTooLarge": true,
    "minConfidence": 0.6,
    "contested": "drop"
  }
}
```

`env` values must be strings. Secret and dangerous runtime keys are rejected, including exact `NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `PATH`, `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CONFIG`, and any key containing `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, or `CREDENTIAL` (case-insensitive). For host-mode provider secrets on a timer deployment, use the systemd `EnvironmentFile`; for CI, configure the runner service environment. In Docker mode, mount the CLI's auth/config files.

### `onFindings`: `comment` vs `block`

This controls what happens when the final review contains **blocking** findings (`P0` or `P1`). The review comment is posted in both cases.

| `onFindings` | With P0/P1 findings | Merge effect when the `debate-review` check is required |
| --- | --- | --- |
| `comment` | Posts the review; status is `success` (gh) or check conclusion `success` (github-app). | Does **not** block. |
| `block` | Posts the review; status is `failure` (gh) or check conclusion `failure` (github-app). | Blocks while the head SHA has P0/P1 findings. |

P2-only or clean reviews are successful in both modes. Withdrawn findings are ignored when counting. `onFindings` is required on every profile; there is no global default for it.

### `onTooLarge`: `warn` vs `block`

Oversized PRs are those whose changed-file count is **greater than** `maxChangedFiles`. The factory skips the review, records a `too-large` result, and sets a status independently of `onFindings`.

| `onTooLarge` | GitHub status (`gh`) | Check conclusion (`github-app`) | Merge effect |
| --- | --- | --- | --- |
| `warn` | `success` | `neutral` | Non-blocking. |
| `block` | `failure` | `failure` | Blocks until the PR is split. |

`commentOnTooLarge: true` (the default) posts one PR comment with the marker `<!-- debate-review-too-large -->` explaining the file count and limit. The marker is checked across existing comments, so repeated pushes do not spam the PR. Set it to `false` to skip the comment; the status is still published.

`onTooLarge` and `commentOnTooLarge` can be set at the defaults, profile, or repo level. Resolution is `repo` → `profile` → `defaults`.

### `minConfidence` and `contested`

Both are optional and are forwarded to `review-pr.mjs` only when set. When omitted, the installed skill's own defaults apply (`0.5` and `post` on current releases), so a skill upgrade does not silently keep an old factory default.

- `minConfidence` — number from `0` to `1`. Drops main and debate findings below this confidence.
- `contested` — `post` keeps a finding the debate refuted, tagged contested; `drop` omits it.

Both can be set at the defaults or profile level. They are not repo-level overrides. The setup wizard leaves them unset unless you choose a value, so the skill's defaults stay in control.

## Triggers and deployment

Every repo has one trigger:

| Trigger | What runs it | Workflow file needed? |
| --- | --- | --- |
| `poll` | The systemd timer on the VPS. | No. |
| `ci` | A self-hosted GitHub Actions runner. | Yes, in each CI-enabled repo. |
| `both` | Both. Atomic claims prevent duplicate work. | Yes, in each CI-enabled repo. |

The poller ignores `ci`-only repos. CI ignores `poll`-only repos because `ci-run.mjs` passes `source: "ci"` and the factory checks the configured trigger.

### Polling mode (`poll` and `both`)

Setup generates two units:

- `generated/systemd/debate-review-poller.service` — a `Type=oneshot` service that runs `poller/poll.mjs` as the setup user, with the factory directory as `WorkingDirectory`, the current `PATH`, and `FACTORY_CONFIG` set to the absolute config path.
- `generated/systemd/debate-review-poller.timer` — runs the service one minute after boot and then three minutes after the previous run becomes inactive.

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

The service's `User=` is the OS user who ran setup. That user must be able to read the config (`0600`), the global lane file, the installed skills, `gh` auth, and any `.pem` key, and must be able to write `stateDir`. Running setup as a different user than the timer/runner is the most common permissions mistake.

For host-mode reviewer provider keys, the generated service includes a commented `EnvironmentFile` line, for example:

```ini
# EnvironmentFile=/home/<user>/.config/debate-review-factory.env
```

Create that file with `chmod 600` if your CLIs need environment-based credentials. Do not put those keys in `profiles.*.env`; secret-looking keys are rejected there.

### CI mode (`ci` and `both`)

Setup generates `generated/debate-review.yml`. Copy it into **each CI-enabled repo** as `.github/workflows/debate-review.yml`:

```bash
mkdir -p /path/to/repo/.github/workflows
cp generated/debate-review.yml /path/to/repo/.github/workflows/debate-review.yml
```

The generated workflow:

- runs on `pull_request` events `opened`, `synchronize`, `reopened`, and `ready_for_review`;
- has `concurrency` keyed by repository and PR number with `cancel-in-progress: true`;
- skips drafts and forks in the job condition;
- runs on the runner label chosen during setup (default `self-hosted`);
- passes `FACTORY_REPO`, `FACTORY_PR`, and the absolute `FACTORY_CONFIG` path as environment variables, then runs the absolute Node binary and `ci/ci-run.mjs`;
- deliberately keeps `${{ }}` expressions out of the shell `run:` block (they are resolved by GitHub in the `env:` block instead).

Register a **per-repo self-hosted runner** on the VPS as the same OS user. In the repo: **Settings → Actions → Runners → New self-hosted runner**, then follow the downloaded runner's `./config.sh` instructions. Run it interactively with `./run.sh`, or install it as a service with `./svc.sh install` and `./svc.sh start`. If the VPS also runs the poller, use the same user for both.

`ci/ci-run.mjs`:

1. Resolves the target from `--repo`/`--pr`, then `FACTORY_REPO`/`FACTORY_PR`, then `GITHUB_REPOSITORY`, then `GITHUB_EVENT_PATH` (`repository.full_name` and `pull_request.number`).
2. Loads and validates the factory config.
3. Calls the same `reviewIfEligible` engine as the poller, with `source: "ci"`.
4. Exits `0` for normal outcomes (including skipped and already-handled), `1` for failed, dry-run-failed, or interrupted outcomes, and `2` for usage/config errors.

You can test CI mode manually without waiting for GitHub:

```bash
npm run ci -- --repo OWNER/REPO --pr 123 --dry-run
FACTORY_REPO=OWNER/REPO FACTORY_PR=123 npm run ci
```

The workflow does not use `actions/checkout`: `ci-run.mjs` uses `gh`/`git` and the factory config directly, and host-mode `review-pr.mjs` prepares its own disposable checkout. The CI job only needs the runner to reach the factory directory, skills, config, and GitHub.

If you move the factory, change the Node path, or use a different runner label, re-run setup or edit the generated workflow; its paths are absolute.

### Both mode and deduplication

With `both`, CI provides fast feedback and the poller acts as a safety net. They can overlap for the same PR and commit. The factory prevents duplicate reviews with an atomic per-head claim:

```text
<stateDir>/<owner>/<repo>/<pr>/<sha>.claim
<stateDir>/<owner>/<repo>/<pr>/<sha>.result.json
```

- The claim is created by writing a temporary file and publishing it with `linkSync` (or `open(..., "wx")` where hard links are not available). Only one process wins.
- A second poller or CI run sees the active claim and returns `claimed-elsewhere` without running the reviewers or posting anything.
- Terminal results (`done`, `skipped`, `superseded`, or `failed` at `maxAttempts`) block later runs for that head SHA.
- Failed runs below `maxAttempts` can be retried on a later poll/CI run.
- Claims whose recorded PID is dead are reclaimed; empty/corrupt claims are reclaimed after a short grace period.
- Release is token-checked, so a process cannot delete a claim it does not own.

For `both` to be effective, the poller and the CI runner must use the **same config file** (same `stateDir`) and normally the same OS user. If they use different state directories or permission boundaries, deduplication cannot work and you may get duplicate reviews.

Status and too-large comment posting use outbox flags in the result JSON (`statusPosted`, `commentPosted`). If a status or comment call fails transiently, a later run reconciles it without re-running the review.

## Merge gate: require the `debate-review` check

In the repository's branch ruleset (or branch protection rule) for `main`, add a required status check named exactly:

```text
debate-review
```

The check is attached to the PR head SHA. A new commit gets a new check.

- With `identity.mode: "gh"`, the factory publishes a **GitHub Commit Status** with context `debate-review` via the Status API.
- With `identity.mode: "github-app"`, the factory publishes a **Check Run** named `debate-review` via the Checks API.

Both appear as `debate-review` in the ruleset's status-check picker. In `github-app` mode, `too-large: warn` uses conclusion `neutral`, which satisfies the required check without blocking merge. `too-large: block` and `onFindings: block` with P0/P1 use `failure`.

Suggested policy:

- Use `onFindings: "block"` if findings should prevent merging; use `"comment"` if the review is advisory.
- Use `onTooLarge: "warn"` if oversized PRs should be visibly flagged but not block; use `"block"` to force splitting.
- Keep `commentOnTooLarge: true` so authors know why the PR was skipped.

If the check never appears, verify that a real (non-dry-run) run happened for the current head SHA, that the repo has the correct config, and that the App has Checks write permission (in `github-app` mode).

## Optional GitHub App identity

By default the factory uses the `gh` CLI account. For a bot identity and Check Runs, use a GitHub App:

```json
"identity": {
  "mode": "github-app",
  "appId": "123456",
  "installationId": "78901234",
  "privateKeyPath": "/etc/debate-review-factory/app.pem"
}
```

`appId` and `installationId` may be positive integers or numeric strings; they are normalized to strings. `privateKeyPath` must be absolute. The setup wizard accepts `~` and expands it before saving.

### Minimal repository permissions

Grant the App only:

| Permission | Access | Why |
| --- | --- | --- |
| **Contents** | Read | Clone/fetch PR branches and base commits. |
| **Pull requests** | Read & write | Post the review, inline comments, and too-large split advice. |
| **Checks** | Read & write | Create/update the `debate-review` check run, including `neutral` on `too-large: warn`. |

Metadata read is implied by GitHub. Install the App on every repository or organization the factory reviews.

### Private key handling

- Store the `.pem` outside the repository, e.g. `/etc/debate-review-factory/app.pem` or the service user's home.
- Restrict it to the service user: `chmod 600 app.pem` and `chown <service-user> app.pem`.
- `.pem` files are gitignored, but never rely on that alone; keep the key off the repo checkout entirely.
- The key is read only to sign short-lived RS256 JWTs. It is never logged or written into state.

### Token behavior

The factory creates a 9-minute App JWT, exchanges it for an installation access token, and caches the token. It refreshes when less than five minutes remain and refreshes again before publishing the final status, so long reviews do not fail on token expiry. Credentials are supplied to `gh`/`git` through environment variables (`GH_TOKEN` plus `GIT_CONFIG_*` credential-helper settings); the factory does not rewrite `~/.gitconfig`.

`gh` is still used as the HTTP client, so the binary must be installed, but the App installation token supplies the credentials for factory operations. In `github-app` mode, an already-reviewed head and a `too-large: warn` result use a `neutral` check conclusion; other success outcomes use `success`.

## Optional Docker isolation

By default (`sandbox.mode: "host"`), reviewer CLIs run directly on the host with the service user's environment. For stronger isolation, run the review inside a disposable container:

```json
"defaults": {
  "sandbox": {
    "mode": "docker",
    "image": "debate-review-sandbox:latest",
    "network": "none",
    "extraMounts": [
      "/home/reviewer/.config/delegate-skills:/home/node/.config/delegate-skills:ro",
      "/home/reviewer/.claude:/home/node/.claude:ro"
    ]
  }
}
```

Build the shipped image from the repository root:

```bash
docker build -t debate-review-sandbox:latest .
```

The image is based on `node:24-slim`, runs as the non-root `node` user, installs `git` and the `debate-review`/`delegate-skills` skills, and deliberately contains **no `gh` CLI and no GitHub credentials**. The shipped image does not include the reviewer CLIs themselves; if your chosen CLIs are not present, build a derived image that installs them and set `defaults.sandbox.image` to that image.

### What the host and container each do

Host:

1. Resolves the PR head and base SHA.
2. Creates a disposable clone of the PR head, fetches the base commit, and strips untracked agent config (`.claude`, `.codex`, `.opencode`, `opencode.json`, `.mcp.json`, `.cursor`, `.gemini`, `.pi`, `.grok`, `.vscode/mcp.json`, etc.).
3. Mounts the clone **read-only** at `/work` and a per-run output directory at `/out`.
4. Runs the container as `node /opt/skills/debate-review/scripts/review-pr.mjs --local --repo-dir /work --base <baseSha> --main-lane <lane> --debate-lane <lane> --out-dir /out --timeout <stageTimeoutSec>s`.
5. Reads `/out/run.json` and posts one `COMMENT` review with the host's `gh` credentials. In dry-run mode it prints the body and inline comments instead.
6. Before posting, checks for the marker `<!-- debate-review head=<sha>` so the same head is not reviewed twice.

Container hardening:

- read-only root filesystem;
- `/work` read-only;
- only `/out` writable, plus a `tmpfs` at `/tmp` with `noexec,nosuid`;
- `--cap-drop=ALL`;
- `--security-opt=no-new-privileges`;
- `--init`;
- no `gh` binary and no GitHub token.

### Keeping GitHub tokens out of the container

The host removes `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CONFIG`, and GitHub credential variables (`GH_*`, `GITHUB_*`, `GIT_CONFIG_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`) before spawning Docker, and sanitizes secret-looking keys. Host environment is not forwarded wholesale; only `profiles.*.env` (sanitized) becomes container environment. The container never receives the GitHub token used for checkout or posting.

`profiles.*.env` is not a secret channel: config validation rejects keys containing `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, or `CREDENTIAL`, and Docker applies its own secret-key filter again before passing environment. Authenticate reviewer CLIs by mounting their config/auth files with `extraMounts`.

### `extraMounts` rules

- Format: `hostPath:containerPath[:ro|rw]`.
- Both paths must be absolute.
- Mount mode, if present, must be `ro` or `rw`.
- GitHub credential paths are rejected: `.git-credentials`, `.config/gh`, and any path containing `GH_TOKEN` or `GITHUB_TOKEN`.
- Mounts are validated even when `mode` is `host`, but they are only applied in Docker mode.

For the default image, the container user is `node` with home `/home/node`. Mount the global lane file so `review-pr.mjs` can resolve lane names inside the container, and mount only the CLI config/auth the reviewers need. Prefer `:ro`; use `:rw` only if a CLI must refresh its own auth state. If you use a custom image with a different user/home, adjust the container paths.

`network` is optional. If omitted, Docker uses its default bridge networking. Set `"network": "none"` to disable egress, but most hosted model CLIs need network access. The validator allows only letters, digits, dot, dash, underscore, and colon in the network name.

Docker isolation is optional and does not replace normal host hygiene: use a dedicated service user, keep the Docker socket restricted, and remember that membership in the `docker` group is effectively root-equivalent on many systems.

## Full config reference

Every config file is validated strictly. Unknown keys are rejected, `schemaVersion` must be `1`, and an invalid file makes `poll`/`ci` exit `2`.

### Top level

| Key | Required | Type | Notes |
| --- | --- | --- | --- |
| `schemaVersion` | Yes | integer | Must be exactly `1`. |
| `defaults` | No | object | Global defaults and limits. |
| `identity` | No | object | Defaults to `{ "mode": "gh" }`. |
| `profiles` | Yes | object | Non-empty map of profile name → profile. |
| `repos` | Yes | object | Map of `OWNER/REPO` → repo policy. May be empty, but nothing runs until repos are configured. |

### `defaults`

| Key | Type / allowed | Default | Notes |
| --- | --- | --- | --- |
| `reviewScript` | absolute path | auto-discovered | If set, used as the `review-pr.mjs` path. Otherwise the factory uses `REVIEW_PR_SCRIPT` if set, then searches `DELEGATE_SKILLS_DIR`, `~/.agents/skills`, `~/.claude/skills`, and `~/.codex/skills`. |
| `stateDir` | absolute path | `<project>/state` | Claims, result JSON, and daily counters. Computed from the config location: a config in a `config/` directory resolves to its parent's `state/`; otherwise `state/` beside the config. Must be writable by the service user. |
| `maxChangedFiles` | integer `1`–`5000` | `150` | A PR is too large when `changedFiles > maxChangedFiles`. |
| `dailyLimit` | integer `1`–`1000` | `10` | Reviews per repo per UTC day. Enforced only on real runs, not dry-runs. Skipped/superseded runs are not counted. |
| `debounceSec` | integer `0`–`3600` | `120` | Wait after eligibility, then re-check the head to let rapid pushes settle. The factory re-checks up to five times. `0` disables. Dry-runs do not debounce. |
| `maxAttempts` | integer `1`–`10` | `3` | Failed reviews are retried on later runs until this many attempts; then a terminal failure status is published. |
| `stageTimeoutSec` | integer `60`–`7200` | `1800` | Passed to `review-pr.mjs` as its per-implementer relay `--timeout`. |
| `reviewTimeoutSec` | integer `60`–`14400` | `5400` | Overall factory watchdog for the review process/container. At the defaults level it must be `>= stageTimeoutSec`; a lower repo override is clamped upward. Timeout counts as a failed attempt. |
| `onTooLarge` | `warn` or `block` | `warn` | Independent of `onFindings`. |
| `commentOnTooLarge` | boolean | `true` | Post the deduplicated split-advice PR comment when a PR is too large. |
| `sandbox` | object | `{ "mode": "host" }` | Optional Docker isolation. See below. |

`reviewScript` and `stateDir` are not allowed to be relative. At the defaults level, validation rejects `reviewTimeoutSec < stageTimeoutSec`. At the repo level, the resolved `reviewTimeoutSec` is clamped upward to at least the resolved `stageTimeoutSec`.

### `defaults.sandbox`

| Key | Type / allowed | Default | Notes |
| --- | --- | --- | --- |
| `mode` | `host` or `docker` | `host` | Docker mode uses the host for checkout/posting and the container only for review. |
| `image` | non-empty string | `debate-review-sandbox:latest` | Only used in Docker mode. |
| `network` | string; letters, digits, `.`, `-`, `_`, `:` | omitted | Docker `--network` value. Omitted means Docker's default networking. |
| `extraMounts` | array of `hostPath:containerPath[:ro\|rw]` | `[]` | Absolute paths. GitHub credential paths are rejected. Only applied in Docker mode. |

### `identity`

| Key | Type / allowed | Required for | Notes |
| --- | --- | --- | --- |
| `mode` | `gh` or `github-app` | Yes if `identity` is present | Defaults to `gh` when `identity` is omitted. |
| `appId` | positive integer or numeric string | `github-app` | Normalized to a string. |
| `installationId` | positive integer or numeric string | `github-app` | Normalized to a string. |
| `privateKeyPath` | absolute path | `github-app` | Must be readable by the service user. Use `0600`. |

With `mode: "gh"`, no other identity keys are allowed. With `mode: "github-app"`, all three App fields are required.

### `profiles.<name>`

| Key | Type / allowed | Required | Notes |
| --- | --- | --- | --- |
| `mainLane` | non-empty string | Yes | Lane name from the global delegate config. |
| `debateLane` | non-empty string | Yes | Must differ from `mainLane`. |
| `env` | object of string → string | No (default `{}`) | Passed to the reviewer process; secret/dangerous keys are rejected. In Docker mode, sanitized before entering the container. |
| `onFindings` | `comment` or `block` | Yes | `comment` never blocks on findings; `block` fails the check on P0/P1. |
| `onTooLarge` | `warn` or `block` | No | Falls back to `defaults.onTooLarge`. |
| `commentOnTooLarge` | boolean | No | Falls back to `defaults.commentOnTooLarge`. |

### `repos.<OWNER/REPO>`

| Key | Type / allowed | Required | Notes |
| --- | --- | --- | --- |
| `profile` | string | Yes | Must name an existing profile. |
| `trigger` | `poll`, `ci`, or `both` | Yes | Selects the systemd poller, CI workflow, or both. |
| `authors` | non-empty array of strings | Yes | Allowed GitHub login allowlist; comparison is case-insensitive. Drafts and forks are always skipped. |
| `maxChangedFiles` | integer `1`–`5000` | No | Overrides the global default for this repo. |
| `dailyLimit` | integer `1`–`1000` | No | Overrides the global default for this repo. |
| `debounceSec` | integer `0`–`3600` | No | Overrides the global default for this repo. |
| `maxAttempts` | integer `1`–`10` | No | Overrides the global default for this repo. |
| `stageTimeoutSec` | integer `60`–`7200` | No | Overrides the global default for this repo. |
| `reviewTimeoutSec` | integer `60`–`14400` | No | Overrides the global default for this repo; clamped to at least the resolved stage timeout. |
| `onTooLarge` | `warn` or `block` | No | Overrides the profile/global value. |
| `commentOnTooLarge` | boolean | No | Overrides the profile/global value. |

Repo keys must look like `OWNER/REPO`, with no dot segments, extra slashes, whitespace, or newlines. Lookup is case-insensitive, but the configured key is used as the canonical repo name.

There is no per-repo `sandbox` or `env`. Sandbox settings are global under `defaults`; environment is set on the profile.

### Resolution order

- Limits (`maxChangedFiles`, `dailyLimit`, `debounceSec`, `maxAttempts`, `stageTimeoutSec`, `reviewTimeoutSec`): repo override → `defaults`.
- `onTooLarge` and `commentOnTooLarge`: repo override → profile → `defaults`.
- `onFindings`: profile only (required).
- `sandbox`: `defaults` only.
- `stateDir`, `reviewScript`: `defaults` only.
- Lanes and profile `env`: profile only; lane definitions come from the global delegate config.

### Annotated example

```json
{
  "schemaVersion": 1,
  "defaults": {
    "reviewScript": "/home/reviewer/.agents/skills/debate-review/scripts/review-pr.mjs",
    "stateDir": "/home/reviewer/debate-review-factory/state",
    "maxChangedFiles": 150,
    "dailyLimit": 10,
    "debounceSec": 120,
    "maxAttempts": 3,
    "stageTimeoutSec": 1800,
    "reviewTimeoutSec": 5400,
    "onTooLarge": "warn",
    "commentOnTooLarge": true,
    "sandbox": {
      "mode": "docker",
      "image": "debate-review-sandbox:latest",
      "network": "none",
      "extraMounts": [
        "/home/reviewer/.config/delegate-skills:/home/node/.config/delegate-skills:ro",
        "/home/reviewer/.claude:/home/node/.claude:ro"
      ]
    }
  },
  "identity": { "mode": "gh" },
  "profiles": {
    "default": {
      "mainLane": "review-main",
      "debateLane": "review-debate",
      "env": {},
      "onFindings": "comment",
      "onTooLarge": "warn",
      "commentOnTooLarge": true
    },
    "strict": {
      "mainLane": "review-main",
      "debateLane": "review-debate",
      "env": {},
      "onFindings": "block",
      "onTooLarge": "block",
      "commentOnTooLarge": true
    }
  },
  "repos": {
    "OWNER/REPO": {
      "profile": "default",
      "trigger": "both",
      "authors": ["your-github-login"],
      "maxChangedFiles": 150
    }
  }
}
```

## Commands and environment variables

### Commands

```bash
npm run setup [-- --config PATH --skip-bootstrap]
npm run bootstrap [-- --check-only --update --config PATH]
npm run check [-- --profile NAME --main-lane LANE --debate-lane LANE --timeout DUR]
npm run poll [-- --dry-run --config PATH]
npm run ci [-- --repo OWNER/REPO --pr N --dry-run --config PATH]
npm test
```

Direct entry points are also available:

```bash
node bootstrap/install.mjs --help
node setup/wizard.mjs --help
node poller/poll.mjs --help
node ci/ci-run.mjs --help
```

### Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `FACTORY_CONFIG` | setup, bootstrap, poll, ci | Config path. Defaults to `./config/factory.config.json`. |
| `REVIEW_PR_SCRIPT` | host review path | Fallback `review-pr.mjs` path when `defaults.reviewScript` is not set. |
| `DELEGATE_SKILLS_DIR` | skill discovery, Docker | Root containing installed skills. The Docker image sets it to `/opt/skills`. |
| `FACTORY_REPO` | ci | Target `OWNER/REPO`. |
| `FACTORY_PR` | ci | Target PR number. |
| `GITHUB_REPOSITORY` | ci | Repository fallback provided by GitHub Actions. |
| `GITHUB_EVENT_PATH` | ci | Event JSON fallback for repo and PR number. |
| `XDG_CONFIG_HOME` | delegate-skills | Changes where the global lane file lives (`$XDG_CONFIG_HOME/delegate-skills/config.json`). |

## Troubleshooting

### Exit `3` / `already-reviewed`

`review-pr.mjs` exits `3` when the current PR head already has a `debate-review` comment and `--force` was not passed. The factory treats this as a **successful terminal outcome**, not a failure:

- result reason: `already-reviewed`;
- `gh` mode: status `success`;
- `github-app` mode: check conclusion `neutral`;
- no duplicate review is posted.

This is expected when the factory runs twice, when CI and the poller race, or when the GitHub review already exists but local state was cleared. To deliberately re-review the same head, run `review-pr.mjs` manually with `--force`; the factory itself does not force duplicate reviews.

### `dailyLimit` reached

The message looks like:

```text
OWNER/REPO#123: daily limit (10) reached
```

`dailyLimit` is per repository, per UTC day, and counts real review attempts (`done`/failed records plus live in-flight claims), excluding skipped and superseded runs. Dry-runs do not count and are not limited. Wait for UTC midnight or raise `defaults.dailyLimit` / the repo override. This is a normal safety valve, not an error.

### `debounceSec` waits or appears idle

After a PR passes eligibility, the factory waits `debounceSec` seconds and re-fetches the head, repeating up to five times if new commits keep arriving. This lets rapid pushes settle so a stale commit is not reviewed. Set `debounceSec: 0` to review immediately. Dry-run mode skips debounce entirely, so a dry-run can finish much faster than a real run.

### Mid-run head change / `superseded`

A watchdog checks the PR every 30 seconds while a review is running. If the head SHA changes, the PR closes/merges, or it becomes a draft, the factory cancels the running reviewer (or Docker container) and records `superseded`:

- `gh` mode: status `error`;
- `github-app` mode: check conclusion `cancelled`;
- the old head is not retried;
- the new head is reviewed on the next poll or CI run.

Seeing `superseded` in the logs is normal when someone pushes during a review. To avoid it, don't push again until the review finishes, or temporarily raise `debounceSec`.

### `TLS handshake timeout` with `gh` (IPv6)

Symptoms include `net/http: TLS handshake timeout`, `dial tcp [2001:...]:443: i/o timeout`, or `gh` hanging while `git` also stalls. This often means the host has a broken IPv6 route and prefers IPv6 over IPv4.

Compare IPv4 and IPv6 connectivity:

```bash
curl -4 -I https://api.github.com
curl -6 -I https://api.github.com
```

If `curl -4` succeeds quickly and `curl -6` hangs or times out, the problem is IPv6 reachability, not the factory. Check `gh api user` and `git ls-remote https://github.com/OWNER/REPO.git` as well. Fix or deprioritize the broken IPv6 route at the OS/network level (for example, prefer IPv4 in `/etc/gai.conf` or disable IPv6 on that interface), then restart the poller or runner. Do not put network workarounds inside the factory config; `gh` and `git` both inherit the host network stack.

### `review-pr.mjs --check`

Use the check to prove both lanes start, are authenticated, and can return JSON before a real PR waits on them. It starts each reviewer with a one-line read-only brief, reads no project files, and exits `1` if either role fails. `npm run check` runs the same check once per configured profile and streams its output (including the skill's same-implementer warning) unchanged.

```bash
node ~/.agents/skills/debate-review/scripts/review-pr.mjs \
  --check \
  --main-lane review-main \
  --debate-lane review-debate
```

The install path may be under `~/.claude/skills` or `~/.codex/skills` depending on your skills setup; use the path printed by `npm run bootstrap`. You can also name implementers explicitly:

```bash
node ~/.agents/skills/debate-review/scripts/review-pr.mjs --check --main opencode --debate claude
```

The check prints one line per role (`ok` or `FAIL`) and an artifacts directory. It warns if agent config exists in the current working directory because `--check` runs in the real tree and does not delete project hooks/MCP config. Common failures are a CLI not installed, not logged in, out of quota, or a lane name that does not exist in `~/.config/delegate-skills/config.json`.

### Config or lane errors

- `Invalid config (...): ...` or exit `2`: run `npm run bootstrap -- --check-only --config /path/to/factory.config.json`. It validates the schema and checks that every profile lane exists.
- `Unknown key ...`: the schema is strict. Remove typos; do not add undocumented fields.
- `Config references unconfigured delegate lane(s)`: run `npm run setup` to create the lane, or choose an existing lane in the profile.
- `reviewScript is not configured or installed`: run `npm run bootstrap`, or set `defaults.reviewScript` to an absolute path.
- `No read-only-capable reviewer CLIs discovered`: install/login a supported CLI (for example `opencode`, `claude`, `agy`, or `codex`) and rerun setup.

### Poller or CI is not processing PRs

Check, in order:

1. The repo key exactly matches `OWNER/REPO` (case-insensitive lookup is supported).
2. The repo `trigger` includes the source: `poll` for the timer, `ci` for the workflow, `both` for either.
3. The PR is open, not a draft, not from a fork, and its author is in `authors`.
4. The head is not already done, not superseded, and not at the daily limit.
5. The same config and state directory are used by the poller and runner.
6. `systemctl status`/`journalctl` for polling, or the Actions run log for CI.

### The `debate-review` check is missing or stuck

- Confirm a real run (not `--dry-run`) happened for the current head SHA.
- Confirm the repo has the correct profile and trigger.
- In `gh` mode, check `gh auth status` and the Status API permissions.
- In `github-app` mode, confirm `Contents: Read`, `Pull requests: Read & write`, and `Checks: Read & write`, and that the App is installed on the repo.
- Confirm the branch ruleset requires the exact name `debate-review`, and that you are looking at the current head SHA, not an older commit.
- If a transient status post failed, the outbox should reconcile it on a later run; check the logs and the result JSON under `<stateDir>/<owner>/<repo>/<pr>/`.

### Docker runs fail

- Verify the daemon is reachable: `docker info`.
- Build the image from the factory root: `docker build -t debate-review-sandbox:latest .`.
- Remember the shipped image has no reviewer CLI. Use a derived image or a custom `defaults.sandbox.image`.
- Mount the global lane config so lane names resolve inside the container.
- Check `extraMounts` paths are absolute and readable by the container user; the validator rejects `.config/gh`, `.git-credentials`, and token-named paths by design.
- If model calls fail, check `network`; `"none"` disables egress.
- Inspect logs and the run's `/out/run.json`; the host records Docker failures as failed attempts and retries up to `maxAttempts`.
