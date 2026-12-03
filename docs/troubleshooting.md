# Troubleshooting

Back to [documentation index](USAGE.md) · Previous: [Commands and environment](commands.md)

Start with the exit code or log line you have. Each section below is self-contained.

| Symptom | Section |
| --- | --- |
| Exit `3` / `already-reviewed` | [Already reviewed](#exit-3--already-reviewed) |
| `daily limit (10) reached` | [Daily limit](#dailylimit-reached) |
| Nothing happens for ~2 minutes | [Debounce](#debouncesec-waits-or-appears-idle) |
| `superseded` in logs | [Head changed mid-run](#mid-run-head-change--superseded) |
| `gh` hangs, TLS timeout | [IPv6](#tls-handshake-timeout-with-gh-ipv6) |
| Lane check fails | [`review-pr.mjs --check`](#review-prmjs---check) |
| Exit `2`, `Unknown key` | [Config or lane errors](#config-or-lane-errors) |
| PRs are not processed | [Poller or CI is idle](#poller-or-ci-is-not-processing-prs) |
| Check missing or stuck | [Missing check](#the-debate-review-check-is-missing-or-stuck) |
| Docker runs fail | [Docker](#docker-runs-fail) |

## Exit `3` / `already-reviewed`

`review-pr.mjs` exits `3` when the current PR head already has a `debate-review` comment and `--force`
was not passed. The factory treats this as a **successful terminal outcome**, not a failure:

- result reason: `already-reviewed`;
- `gh` mode: status `success`;
- `github-app` mode: check conclusion `neutral`;
- no duplicate review is posted.

This is expected when the factory runs twice, when CI and the poller race, or when the GitHub review
already exists but local state was cleared. To deliberately re-review the same head, run
`review-pr.mjs` manually with `--force`; the factory itself does not force duplicate reviews.

## `dailyLimit` reached

The message looks like:

```text
OWNER/REPO#123: daily limit (10) reached
```

`dailyLimit` is per repository, per UTC day, and counts real review attempts (`done`/failed records plus
live in-flight claims), excluding skipped and superseded runs. Dry-runs do not count and are not limited.
Wait for UTC midnight or raise `defaults.dailyLimit` / the repo override. This is a normal safety valve,
not an error.

## `debounceSec` waits or appears idle

After a PR passes eligibility, the factory waits `debounceSec` seconds and re-fetches the head, repeating
up to five times if new commits keep arriving. This lets rapid pushes settle so a stale commit is not
reviewed. Set `debounceSec: 0` to review immediately. Dry-run mode skips debounce entirely, so a dry-run
can finish much faster than a real run.

## Mid-run head change / `superseded`

A watchdog checks the PR every 30 seconds while a review is running. If the head SHA changes, the PR
closes/merges, or it becomes a draft, the factory cancels the running reviewer (or Docker container) and
records `superseded`:

- `gh` mode: status `error`;
- `github-app` mode: check conclusion `cancelled`;
- the old head is not retried;
- the new head is reviewed on the next poll or CI run.

Seeing `superseded` in the logs is normal when someone pushes during a review. To avoid it, don't push
again until the review finishes, or temporarily raise `debounceSec`.

## `TLS handshake timeout` with `gh` (IPv6)

Symptoms include `net/http: TLS handshake timeout`, `dial tcp [2001:...]:443: i/o timeout`, or `gh`
hanging while `git` also stalls. This often means the host has a broken IPv6 route and prefers IPv6 over
IPv4.

Compare IPv4 and IPv6 connectivity:

```bash
curl -4 -I https://api.github.com
curl -6 -I https://api.github.com
```

If `curl -4` succeeds quickly and `curl -6` hangs or times out, the problem is IPv6 reachability, not
the factory. Check `gh api user` and `git ls-remote https://github.com/OWNER/REPO.git` as well. Fix or
deprioritize the broken IPv6 route at the OS/network level (for example, prefer IPv4 in `/etc/gai.conf`
or disable IPv6 on that interface), then restart the poller or runner. Do not put network workarounds
inside the factory config; `gh` and `git` both inherit the host network stack.

## `review-pr.mjs --check`

Use the check to prove both lanes start, are authenticated, and can return JSON before a real PR waits on
them. It starts each reviewer with a one-line read-only brief, reads no project files, and exits `1` if
either role fails. `npm run check` runs the same check once per configured profile and streams its
output (including the skill's same-implementer warning) unchanged.

```bash
node ~/.agents/skills/debate-review/scripts/review-pr.mjs \
  --check \
  --main-lane review-main \
  --debate-lane review-debate
```

The install path may be under `~/.claude/skills` or `~/.codex/skills` depending on your skills setup;
use the path printed by `npm run bootstrap`. You can also name implementers explicitly:

```bash
node ~/.agents/skills/debate-review/scripts/review-pr.mjs --check --main opencode --debate claude
```

The check prints one line per role (`ok` or `FAIL`) and an artifacts directory. It warns if agent config
exists in the current working directory because `--check` runs in the real tree and does not delete
project hooks/MCP config. Common failures are a CLI not installed, not logged in, out of quota, or a lane
name that does not exist in `~/.config/delegate-skills/config.json`.

## Config or lane errors

- `Invalid config (...)` or exit `2`: run
  `npm run bootstrap -- --check-only --config /path/to/factory.config.json`. It validates the schema and
  checks that every profile lane exists.
- `Unknown key ...`: the schema is strict. Remove typos; do not add undocumented fields.
- `Config references unconfigured delegate lane(s)`: run `npm run setup` to create the lane, or choose an
  existing lane in the profile.
- `reviewScript is not configured or installed`: run `npm run bootstrap`, or set
  `defaults.reviewScript` to an absolute path.
- `No read-only-capable reviewer CLIs discovered`: install/login a supported CLI (for example `opencode`,
  `claude`, `agy`, or `codex`) and rerun setup.

## Poller or CI is not processing PRs

Check, in order:

1. The repo key exactly matches `OWNER/REPO` (case-insensitive lookup is supported).
2. The repo `trigger` includes the source: `poll` for the timer, `ci` for the workflow, `both` for either.
3. The PR is open, not a draft, not from a fork, and its author is in `authors`.
4. The head is not already done, not superseded, and not at the daily limit.
5. The same config and state directory are used by the poller and runner.
6. `systemctl status`/`journalctl` for polling, or the Actions run log for CI.

## The `debate-review` check is missing or stuck

- Confirm a real run (not `--dry-run`) happened for the current head SHA.
- Confirm the repo has the correct profile and trigger.
- In `gh` mode, check `gh auth status` and the Status API permissions.
- In `github-app` mode, confirm `Contents: Read`, `Pull requests: Read & write`, and
  `Checks: Read & write`, and that the App is installed on the repo.
- Confirm the branch ruleset requires the exact name `debate-review`, and that you are looking at the
  current head SHA, not an older commit.
- If a transient status post failed, the outbox should reconcile it on a later run; check the logs and
  the result JSON under `<stateDir>/<owner>/<repo>/<pr>/`.

## Docker runs fail

- Verify the daemon is reachable: `docker info`.
- Build the image from the factory root: `docker build -t debate-review-sandbox:latest .`
- Remember the shipped image has no reviewer CLI. Use a derived image or a custom
  `defaults.sandbox.image`.
- Mount the global lane config so lane names resolve inside the container.
- Check `extraMounts` paths are absolute and readable by the container user; the validator rejects
  `.config/gh`, `.git-credentials`, and token-named paths by design.
- If model calls fail, check `network`; `"none"` disables egress.
- Inspect logs and the run's `/out/run.json`; the host records Docker failures as failed attempts and
  retries up to `maxAttempts`.

See also: [Commands and environment](commands.md) and [Configuration](configuration.md).

Next: [Development](development.md).
