# debate-review-factory

Two independent reviewer lanes/models review the same pull request, debate their findings, and the
factory posts **one consolidated review** plus a `debate-review` status/check that can gate merging.
Run it from a systemd timer on a VPS, a self-hosted GitHub Actions runner, or both.

- **Repository:** <https://github.com/MohamedAlsayed334/debate-review-factory>
- **Documentation:** [`docs/USAGE.md`](docs/USAGE.md) — index of the split guides
- **Architecture:** [`docs/plan.md`](docs/plan.md)
- **License:** MIT (see [License](#license))

## Built on

The factory is a thin orchestration layer over two skills **owned and maintained by
[@amElnagdy](https://github.com/amElnagdy)**:

| Skill | Owner | What it does here |
| --- | --- | --- |
| [`debate-review`](https://github.com/amElnagdy/review-skills) | [@amElnagdy](https://github.com/amElnagdy) | Runs the two reviewer lanes, their main-vs-debate pass, and emits the final review JSON. |
| [`delegate-skills`](https://github.com/amElnagdy/delegate-skills) | [@amElnagdy](https://github.com/amElnagdy) | Defines lanes (`implementer` + optional `model`) in `~/.config/delegate-skills/config.json` and discovers installed reviewer CLIs. |

`npm run bootstrap` installs both skills globally from `amElnagdy/review-skills` and
`amElnagdy/delegate-skills` when they are missing. Everything else in this repo is the factory's own
work: eligibility, atomic claims/dedup, debounce, daily limits, statuses, and deployment files.

## How a review flows

```mermaid
flowchart LR
  PR["GitHub PR<br/>(open / push / ready)"] --> T{"Trigger mode"}
  T -->|"poll (systemd timer)"| P["poller/poll.mjs<br/>scans open PRs"]
  T -->|"ci (PR event → runner)"| C["ci/ci-run.mjs<br/>reviews this PR"]
  P --> E["Eligibility check<br/>draft · fork · authors · maxChangedFiles"]
  C --> E
  E -->|"skip / too large"| S0["Post split advice (if too large)<br/>+ status/check"]
  E -->|"eligible"| CL["Atomic lock<br/>&lt;sha&gt;.claim"]
  CL -->|"already claimed/done"| S1["Exit cleanly (no duplicate)"]
  CL -->|"acquired"| DB["Debounce + 30s watchdog<br/>(head change ⇒ superseded)"]
  DB --> DR["debate-review skill<br/>main → debate → final (if findings)"]
  DR --> OUT["Post 1 COMMENT review<br/>+ debate-review status/check<br/>+ save &lt;sha&gt;.result.json"]
```

## Capabilities

| Area | What you get |
| --- | --- |
| **Reviewers** | Any two read-only-capable lanes — mix CLIs (`agy` + `opencode`, `claude` + `codex`, `copilot` + `grok`, …) or two models from one model-aware CLI. |
| **Setup** | Interactive wizard (`npm run setup`): installs missing skills, discovers CLIs/models, writes global lanes, profiles, repo policies, and deployment files. |
| **Triggers** | `poll` (systemd timer), `ci` (self-hosted runner), or `both`; atomic per-head claims prevent duplicate reviews. |
| **Policy** | Trusted `authors` allowlist, drafts/forks skipped, `onFindings` (`comment` \| `block`), independent `onTooLarge` (`warn` \| `block`) with one deduplicated split-advice comment, `dailyLimit`, debounce, mid-run cancellation when the head changes. |
| **Merge gate** | A single `debate-review` status/check per head SHA; require it in the repository's branch rules. |
| **Identity** | `gh` CLI account (default), or a GitHub App with short-lived RS256 installation tokens and Check Runs. |
| **Isolation** | Optional Docker sandbox: the host does checkout, posting, and statuses; the container reviews without `gh` and without GitHub tokens. |
| **Footprint** | ESM only, Node built-ins only, **zero runtime npm dependencies**. |

### Which two reviewers?

| Pairing | Example | Requires |
| --- | --- | --- |
| Two different CLIs | `agy` + `opencode`, `claude` + `codex`, `copilot` + `grok` | Both CLIs are read-only-capable. |
| Two models, one CLI | `opencode` + `opencode` | That CLI's discovery report lists more than one model. |
| Same CLI, different dials | effort / variant settings | The CLI supports those dials. |

Only the two lane **names** must differ (`mainLane !== debateLane`). `opencode` is a common example,
not a requirement: two different CLIs always work, and any model-aware CLI can provide two models.

## Quick start

Prerequisites: Node.js >= 18, `git`, an authenticated `gh`, and at least two read-only-capable
reviewer CLIs installed and logged in. Docker is optional. Run setup, the timer, and any self-hosted
runner as the **same OS user**; do not run setup with `sudo`.

### 1 · Clone and run the wizard

```bash
git clone https://github.com/MohamedAlsayed334/debate-review-factory.git
cd debate-review-factory
npm run setup
```

The service is distributed via `git clone`; `package.json` is `"private": true`, so it is not
published to npm.

The wizard bootstraps the host, discovers CLIs, creates lanes and profiles, configures repositories,
writes `config/factory.config.json` (mode `0600`), and generates the systemd/CI files.

### 2 · Preview, then go real

```bash
npm run poll -- --dry-run   # preview reviews in the terminal; posts nothing
npm run poll                # real run: posts reviews, statuses, and split advice
```

`--dry-run` evaluates eligible PRs and prints review bodies and inline comments without posting a
review/status/comment, writing a `.result.json`, enforcing `dailyLimit`, or waiting for
`debounceSec`. It does take the short-lived per-head claim (a concurrent run sees the active claim
and returns `claimed-elsewhere`) and writes reviewer artifacts under `<stateDir>/…/<sha>.run/`. The standalone
`--` tells npm to pass `--dry-run` to the script instead of interpreting it itself.

### 3 · Manual bootstrap (no wizard)

```bash
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
chmod 600 config/factory.config.json
# ensure your lane names exist in ~/.config/delegate-skills/config.json,
# then edit profiles, repos, and authors in config/factory.config.json
npm run check
npm run poll -- --dry-run
```

### 4 · CI mode

```bash
cp generated/debate-review.yml /path/to/repo/.github/workflows/debate-review.yml   # run in each CI-enabled repo
```

## Deploy modes

| Mode | Use |
| --- | --- |
| `poll` | Install `generated/systemd/debate-review-poller.{service,timer}`; the timer polls on your configured interval (default 3 minutes). |
| `ci` | Copy `generated/debate-review.yml` to `.github/workflows/` in each CI-enabled repo and register a per-repo self-hosted runner on the VPS. |
| `both` | Instant CI plus poller safety net; atomic `linkSync` claim locks ensure only one review per PR head. |

See [Triggers and deployment](docs/deployment.md) for install commands and runner setup, and
[Configuration](docs/configuration.md) for the full policy reference.

### Keep it running (always on)

The factory is a one-shot CLI (`npm run poll` or `npm run ci`) — your OS scheduler or runner keeps it running automatically in the background:

- **Built-in watch mode (`poll` / `both` — containers, macOS, Windows, or no `systemd`):**

  ```bash
  npm run poll:watch                     # foreground loop every 180s (3m)
  npm run poll -- --watch --interval 60  # custom interval in seconds (10–86400)
  npm run poll:watch:bg                  # detached background watcher (writes state/poll-watch.pid & poller.log)
  npm run poll:watch:status              # check if background watcher is running
  npm run poll:watch:stop                # stop background watcher cleanly
  ```

- **Linux (`poll` / `both`) — `systemd` timer (generated by `npm run setup`):**

  ```bash
  sudo cp generated/systemd/debate-review-poller.service /etc/systemd/system/
  sudo cp generated/systemd/debate-review-poller.timer /etc/systemd/system/
  sudo systemctl daemon-reload
  sudo systemctl enable --now debate-review-poller.timer
  ```

- **macOS (`poll`):** `systemd` is Linux-only. Schedule `node /path/to/debate-review-factory/poller/poll.mjs` via `launchd` or `cron` (e.g. `*/3 * * * *`).
- **Windows (`poll`):** Schedule `node C:\path\to\debate-review-factory\poller\poll.mjs` via **Task Scheduler** (or use **WSL2** with `systemd` enabled).
- **CI mode (`ci` / `both`) — Linux, macOS, and Windows:** Register GitHub's `actions/runner` service on the host as the same OS user who ran `npm run setup`, and copy `generated/debate-review.yml` into each repo's `.github/workflows/`.

## Merge gate

Require the status check named **`debate-review`** on `main` in the repository's branch ruleset or
branch protection. In `gh` mode it is a Commit Status; in `github-app` mode it is a Check Run. Use
`onFindings: "block"` to fail the check on P0/P1 findings, and `onTooLarge: "block"` to fail oversized
PRs. With `onTooLarge: "warn"`, the check is non-blocking (`success` in `gh` mode, `neutral` in
`github-app` mode). Details: [Merge gate](docs/deployment.md#merge-gate).

## Docker isolation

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

```bash
docker build -t debate-review-sandbox:latest .
```

The host prepares the PR checkout, mounts it read-only at `/work`, runs the review in a read-only
container with `--cap-drop=ALL`, and posts the resulting review/status itself. The image deliberately
has no `gh` and no GitHub token, and does not bundle reviewer CLIs. See
[Docker isolation](docs/docker.md).

## Security notes

- Use a dedicated VPS/service user and least-privilege GitHub credentials.
- Prefer a scoped GitHub App over a broad personal token. The App needs only **Contents: Read**,
  **Pull requests: Read & write**, and **Checks: Read & write**.
- Keep the App `.pem` outside the repo, owned by the service user, with `chmod 600`.
- Setup writes config with mode `0600`, state directories request `0700`, and both are gitignored.
  `.pem` files are gitignored too.
- In host mode, reviewer CLIs run with the service user's environment while inspecting PR diffs. Use
  Docker isolation for stronger separation.
- GitHub tokens are never passed into the Docker container; the host handles checkout, review posting,
  and status updates.
- Do not put secrets in `profiles.*.env`; secret-looking keys are rejected. Use a `0600` systemd
  `EnvironmentFile` for host-mode provider credentials, or mount CLI auth files in Docker mode.

## Developer guide

Everything here runs on Node built-ins; there is nothing to install for tests.

```bash
npm test                              # node --test test/*.test.mjs
node --test test/config.test.mjs       # one suite
node --test test/                     # same as npm test
```

| Directory / file | Contents |
| --- | --- |
| `core/` | Shared engine: `config`, `gh`, `eligibility`, `state`, `review`, `runner`, `sandbox`, `status`, `app-token`, `skills`. |
| `poller/poll.mjs` | Polling entrypoint (`listOpenPRNumbers`, `runPoll`, `parseArgs`). |
| `ci/ci-run.mjs` | CI entrypoint for one PR (`resolveCiTarget`, `runCi`, `parseArgs`). |
| `setup/` | Interactive wizard (`wizard.mjs`, `lib.mjs`, `ui.mjs`). |
| `bootstrap/` | `install.mjs` (skills + tool checks) and `check-lanes.mjs` (`npm run check` wrapper). |
| `test/` | `node:test` suites, one per core module and entrypoint. |
| `templates/`, `systemd/`, `Dockerfile` | Deployment artifacts. |

Conventions worth knowing before a PR:

- ESM only (`.mjs`, `"type": "module"`), no external runtime npm dependencies.
- Every `gh` call goes through `runGh` in `core/gh.mjs` — no shell, optional stdin and timeout,
  retrying transient failures only.
- Tests must never touch `config/factory.config.json` or `state/`; use `/tmp` configs and state dirs.
- Run `npm test` after every edit.

Full details, including how to add a module or a test: [Development](docs/development.md).

## Documentation map

| I want to… | Read |
| --- | --- |
| Install and run for the first time | [`docs/getting-started.md`](docs/getting-started.md) |
| Choose reviewers and write policy | [`docs/configuration.md`](docs/configuration.md) |
| Deploy the poller, CI, and merge gate | [`docs/deployment.md`](docs/deployment.md) |
| Use a GitHub App identity | [`docs/github-app.md`](docs/github-app.md) |
| Run reviews in Docker | [`docs/docker.md`](docs/docker.md) |
| Look up commands and env vars | [`docs/commands.md`](docs/commands.md) |
| Fix a problem | [`docs/troubleshooting.md`](docs/troubleshooting.md) |
| Change the code or run tests | [`docs/development.md`](docs/development.md) |
| Understand the design | [`docs/plan.md`](docs/plan.md) |

## License

MIT — see [`LICENSE`](LICENSE). Copyright (c) 2026 Mohamed Alsayed (MohamedAlsayed334).
