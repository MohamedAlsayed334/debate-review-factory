# debate-review-factory

Portable automated two-model PR review service powered by [`debate-review`](https://github.com/amElnagdy/review-skills) and [`delegate-skills`](https://github.com/amElnagdy/delegate-skills).

Two reviewer CLIs/models debate a PR, the factory posts one consolidated review, and it publishes a `debate-review` status that can gate merging. Run it from a VPS timer, a self-hosted GitHub Actions runner, or both.

**Full documentation:** [`docs/USAGE.md`](docs/USAGE.md) · **Architecture:** [`docs/plan.md`](docs/plan.md)

## Capabilities

- **Any two read-only reviewer lanes/models** — two `opencode` models, `agy` + `opencode`, `claude` + `codex`, `copilot` + `grok`, etc.
- **Interactive setup** (`npm run setup`) — installs the required skills if missing, discovers installed CLIs/models, creates global lanes under `~/.config/delegate-skills/config.json`, configures profiles and repo policies, and generates systemd/CI deployment files.
- **Per-repo triggers** — `poll` (systemd timer), `ci` (self-hosted GitHub Actions runner), or `both` with atomic per-commit claims that prevent duplicate reviews.
- **Per-profile and per-repo policy** — trusted `authors` allowlist; drafts and forks skipped; `onFindings` (`comment` | `block`); independent `onTooLarge` (`warn` | `block`) with a deduplicated split-advice comment; `dailyLimit`; debounce; mid-run cancellation when the head changes.
- **Optional GitHub App identity** — RS256 JWT installation tokens and Checks API, with `neutral` on `too-large: warn`; otherwise the `gh` CLI account is used.
- **Optional Docker isolation** — host does checkout, posting, and statuses; the container reviews without `gh` and without GitHub tokens.

## Quick start

Prerequisites: Node.js >= 18, `git`, an authenticated `gh`, and at least two read-only-capable reviewer CLIs installed and logged in. Docker is optional.

Run setup, the timer, and any self-hosted runner as the **same OS user** so skills, lanes, `gh` auth, config, and state share permissions. Do not run setup with `sudo`.

```bash
git clone <this-repo>
cd debate-review-factory
npm run setup

npm run poll -- --dry-run   # preview reviews in the terminal; posts nothing
npm run poll                # real run: posts reviews, statuses, and split advice
```

`npm run poll -- --dry-run` evaluates eligible PRs and prints review bodies and inline comments without claiming a head, posting a review/status/comment, or enforcing the daily limit. `npm run poll` does the real work. The standalone `--` tells npm to pass `--dry-run` to the script rather than interpret it itself.

Manual path:

```bash
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
npm run check              # run the skill's `--check` against configured lanes
npm run poll -- --dry-run
```

## Deploy modes

| Mode | Use |
| --- | --- |
| `poll` | Install `generated/systemd/debate-review-poller.{service,timer}`; the timer polls every 3 minutes. |
| `ci` | Copy `generated/debate-review.yml` to `.github/workflows/` in each CI-enabled repo and register a per-repo self-hosted runner on the VPS. |
| `both` | Instant CI plus poller safety net; atomic `linkSync` claim locks ensure only one review per PR head. |

See [Triggers and deployment](docs/USAGE.md#triggers-and-deployment) for install commands and runner setup.

## Merge gate

Require the status check named **`debate-review`** on `main` in the repository's branch ruleset or branch protection. In `gh` mode it is a Commit Status; in `github-app` mode it is a Check Run. Use `onFindings: "block"` to fail the check on P0/P1 findings, and `onTooLarge: "block"` to fail oversized PRs. With `onTooLarge: "warn"`, the check is non-blocking (`success` in `gh` mode, `neutral` in `github-app` mode).

## Docker isolation

To review in a disposable container instead of directly on the host:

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

The host prepares the PR checkout, mounts it read-only at `/work`, runs the review in a read-only container with `--cap-drop=ALL`, and posts the resulting review/status itself. The image deliberately has no `gh` and no GitHub token. The shipped image also does not bundle reviewer CLIs; use a derived image that installs them and mount their config/auth via `extraMounts`. See [Docker isolation](docs/USAGE.md#optional-docker-isolation).

## Security notes

- Use a dedicated VPS/service user and least-privilege GitHub credentials.
- Prefer a scoped GitHub App over a broad personal token. The App needs only **Contents: Read**, **Pull requests: Read & write**, and **Checks: Read & write**.
- Keep the App `.pem` outside the repo, owned by the service user, with `chmod 600`.
- Setup writes config with mode `0600`, state directories request `0700`, and both are gitignored. `.pem` files are gitignored too.
- In host mode, reviewer CLIs run with the service user's environment while inspecting PR diffs. Use Docker isolation for stronger separation.
- GitHub tokens are never passed into the Docker container; the host handles checkout, review posting, and status updates.
- Do not put secrets in `profiles.*.env`; secret-looking keys are rejected. Use a `0600` systemd `EnvironmentFile` for host-mode provider credentials, or mount CLI auth files in Docker mode.

## Tests

```bash
npm test   # 43 tests
```
