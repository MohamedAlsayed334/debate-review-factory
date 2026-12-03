# Configuration

Back to [documentation index](USAGE.md) · Previous: [Getting started](getting-started.md) ·
Next: [Deployment](deployment.md)

All policy lives in `config/factory.config.json` on the factory host. This page covers lanes,
profiles, merge policy, and the complete config reference.

## Lanes: any two read-only reviewers

A lane is a named reviewer configuration in `~/.config/delegate-skills/config.json`. The setup wizard
creates lanes through `delegate-setup`, so the file is normally managed for you. A minimal shape looks
like:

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

A lane is just `implementer` plus an optional `model` (and optional effort/variant dials). **Any two
lanes work.** No lane has to be `opencode`:

| Pairing | Example | Requires |
| --- | --- | --- |
| Two different CLIs | `agy` + `opencode`, `claude` + `codex`, `copilot` + `grok` | Both CLIs are read-only-capable and logged in. |
| Two models, one CLI | `opencode` + `opencode` | That CLI's discovery report lists more than one model. |
| Same CLI, different dials | effort / variant settings | The CLI supports those dials. |

Only the two lane **names** in a profile must be different (`mainLane !== debateLane`). The underlying
model or implementer may be the same, though two genuinely different reviewers make the debate more
useful.

Two models from one CLI is possible when that CLI is *model-aware*, meaning its discovery report lists
several models; `opencode` is only the example used throughout these docs. If your preferred CLI lists
a single model, pair it with a different CLI instead — that is the common and fully supported setup.
The installed skill decides whether to warn about a duplicate reviewer; `npm run check` prints that
warning unchanged.

`npm run bootstrap` verifies that every lane referenced by a profile exists in the global lane map.

## Profiles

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

`env` values must be strings. Secret and dangerous runtime keys are rejected, including exact
`NODE_OPTIONS`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `PATH`, `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CONFIG`,
and any key containing `TOKEN`, `SECRET`, `PASSWORD`, `KEY`, or `CREDENTIAL` (case-insensitive). For
host-mode provider secrets on a timer deployment, use the systemd `EnvironmentFile`; for CI, configure
the runner service environment. In Docker mode, mount the CLI's auth/config files.

### `onFindings`: `comment` vs `block`

This controls what happens when the final review contains **blocking** findings (`P0` or `P1`). The
review comment is posted in both cases.

| `onFindings` | With P0/P1 findings | Merge effect when the `debate-review` check is required |
| --- | --- | --- |
| `comment` | Posts the review; status is `success` (gh) or check conclusion `success` (github-app). | Does **not** block. |
| `block` | Posts the review; status is `failure` (gh) or check conclusion `failure` (github-app). | Blocks while the head SHA has P0/P1 findings. |

P2-only or clean reviews are successful in both modes. Withdrawn findings are ignored when counting.
`onFindings` is required on every profile; there is no global default for it.

### `onTooLarge`: `warn` vs `block`

Oversized PRs are those whose changed-file count is **greater than** `maxChangedFiles`. The factory
skips the review, records a `too-large` result, and sets a status independently of `onFindings`.

| `onTooLarge` | GitHub status (`gh`) | Check conclusion (`github-app`) | Merge effect |
| --- | --- | --- | --- |
| `warn` | `success` | `neutral` | Non-blocking. |
| `block` | `failure` | `failure` | Blocks until the PR is split. |

`commentOnTooLarge: true` (the default) posts one PR comment with the marker
`<!-- debate-review-too-large -->` explaining the file count and limit. The marker is checked across
existing comments, so repeated pushes do not spam the PR. Set it to `false` to skip the comment; the
status is still published.

`onTooLarge` and `commentOnTooLarge` can be set at the defaults, profile, or repo level. Resolution is
`repo` → `profile` → `defaults`.

### `minConfidence` and `contested`

Both are optional and are forwarded to `review-pr.mjs` only when set. When omitted, the installed
skill's own defaults apply (`0.5` and `post` on current releases), so a skill upgrade does not silently
keep an old factory default.

- `minConfidence` — number from `0` to `1`. Drops main and debate findings below this confidence.
- `contested` — `post` keeps a finding the debate refuted, tagged contested; `drop` omits it.

Both can be set at the defaults or profile level. They are not repo-level overrides. The setup wizard
leaves them unset unless you choose a value, so the skill's defaults stay in control.

## Full config reference

Every config file is validated strictly. Unknown keys are rejected, `schemaVersion` must be `1`, and an
invalid file makes `poll`/`ci` exit `2`.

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
| `stateDir` | absolute path | `<project>/state` | Claims, result JSON, skill `.run/` artifacts, and state used to compute `dailyLimit`. Computed from the config location: a config in a `config/` directory resolves to its parent's `state/`; otherwise `state/` beside the config. Must be writable by the service user. |
| `maxChangedFiles` | integer `1`–`5000` | `150` | A PR is too large when `changedFiles > maxChangedFiles`. |
| `dailyLimit` | integer `1`–`1000` | `10` | Distinct PR heads reviewed or attempted per repo per UTC day (active, done, and failed count; skipped and superseded do not). Repeated failures on the same head count once. Enforced only on real runs, not dry-runs. |
| `debounceSec` | integer `0`–`3600` | `120` | Wait after eligibility, then re-check the head to let rapid pushes settle. The factory re-checks up to five times. `0` disables. Dry-runs do not debounce. |
| `maxAttempts` | integer `1`–`10` | `3` | Failed reviews are retried on later runs until this many attempts; then a terminal failure status is published. |
| `stageTimeoutSec` | integer `60`–`7200` | `1800` | Passed to `review-pr.mjs` as its per-implementer relay `--timeout`. |
| `reviewTimeoutSec` | integer `60`–`14400` | `5400` | Overall factory watchdog for the review process/container. At the defaults level it must be `>= stageTimeoutSec`; a lower repo override is clamped upward. Timeout counts as a failed attempt. |
| `onTooLarge` | `warn` or `block` | `warn` | Independent of `onFindings`. |
| `commentOnTooLarge` | boolean | `true` | Post the deduplicated split-advice PR comment when a PR is too large. |
| `minConfidence` | number `0`–`1` | omitted | Forwarded to `review-pr.mjs` only when set. Drops main and debate findings below this confidence; omitted keeps the skill's own default. |
| `contested` | `post` or `drop` | omitted | Forwarded to `review-pr.mjs` only when set. `post` keeps a refuted finding tagged contested; `drop` omits it. Omitted keeps the skill's own default. |
| `sandbox` | object | `{ "mode": "host" }` | Optional Docker isolation. See [Docker isolation](docker.md). |

`reviewScript` and `stateDir` are not allowed to be relative. At the defaults level, validation rejects
`reviewTimeoutSec < stageTimeoutSec`. At the repo level, the resolved `reviewTimeoutSec` is clamped
upward to at least the resolved `stageTimeoutSec`.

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

With `mode: "gh"`, no other identity keys are allowed. With `mode: "github-app"`, all three App fields
are required. See [GitHub App identity](github-app.md).

### `profiles.<name>`

| Key | Type / allowed | Required | Notes |
| --- | --- | --- | --- |
| `mainLane` | non-empty string | Yes | Lane name from the global delegate config. |
| `debateLane` | non-empty string | Yes | Must differ from `mainLane`. |
| `env` | object of string → string | No (default `{}`) | Passed to the reviewer process; secret/dangerous keys are rejected. In Docker mode, sanitized before entering the container. |
| `onFindings` | `comment` or `block` | Yes | `comment` never blocks on findings; `block` fails the check on P0/P1. |
| `onTooLarge` | `warn` or `block` | No | Falls back to `defaults.onTooLarge`. |
| `commentOnTooLarge` | boolean | No | Falls back to `defaults.commentOnTooLarge`. |
| `minConfidence` | number `0`–`1` | No | Forwarded to `review-pr.mjs` only when set. Falls back to `defaults.minConfidence`; omitted keeps the skill's own default. |
| `contested` | `post` or `drop` | No | Forwarded to `review-pr.mjs` only when set. Falls back to `defaults.contested`; omitted keeps the skill's own default. |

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

Repo keys must look like `OWNER/REPO`, with no dot segments, extra slashes, whitespace, or newlines.
Lookup is case-insensitive, but the configured key is used as the canonical repo name.

There is no per-repo `sandbox` or `env`. Sandbox settings are global under `defaults`; environment is
set on the profile.

### Resolution order

- Limits (`maxChangedFiles`, `dailyLimit`, `debounceSec`, `maxAttempts`, `stageTimeoutSec`,
  `reviewTimeoutSec`): repo override → `defaults`.
- `onTooLarge` and `commentOnTooLarge`: repo override → profile → `defaults`.
- `minConfidence` and `contested`: profile → `defaults` → skill default.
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
      "commentOnTooLarge": true,
      "minConfidence": 0.6,
      "contested": "drop"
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

Next: [Deployment](deployment.md).
