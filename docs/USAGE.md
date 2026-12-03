# debate-review-factory — Documentation

`debate-review-factory` runs two reviewer CLIs/models in a main-vs-debate loop over a pull request,
posts one consolidated review, and publishes a `debate-review` status that can gate merging. It is
designed to run on a Linux VPS or any machine you control, on a timer, on a self-hosted GitHub Actions
runner, or both.

- Repository: <https://github.com/MohamedAlsayed334/debate-review-factory>
- Configuration lives only in the factory's own `config/factory.config.json` on the host. Reviewed
  repositories never carry the factory's policy.
- Reviewer definitions ("lanes") live in `~/.config/delegate-skills/config.json` so `review-pr.mjs` can
  resolve them while cloning any target repository.
- The factory never edits, approves, or requests changes on a PR. It comments and sets status.

The full guide was split by task so you can read only what you need:

| I want to… | Read |
| --- | --- |
| Install it and run a first review | [Getting started](getting-started.md) |
| Choose the two reviewers and write policy | [Configuration](configuration.md) |
| Deploy the systemd timer or CI runner, set the merge gate | [Deployment](deployment.md) |
| Use a GitHub App instead of the `gh` account | [GitHub App identity](github-app.md) |
| Review inside a disposable container | [Docker isolation](docker.md) |
| Look up commands, flags, and env vars | [Commands and environment](commands.md) |
| Fix a problem | [Troubleshooting](troubleshooting.md) |
| Change the code, run tests, contribute | [Development](development.md) |
| Understand the architecture and scope | [Plan and architecture](plan.md) |

## Suggested reading order

1. [Getting started](getting-started.md) — prerequisites, wizard, manual path, dry-run, lane check.
2. [Configuration](configuration.md) — lanes, profiles, `onFindings`, `onTooLarge`, full reference.
3. [Deployment](deployment.md) — triggers, systemd, CI, deduplication, merge gate.

Add [GitHub App identity](github-app.md) if you want a bot identity and Check Runs, and
[Docker isolation](docker.md) if you want the review to run in a container. Keep
[Troubleshooting](troubleshooting.md) open for your first week.

## The three paths at a glance

| Path | Command | Use when |
| --- | --- | --- |
| Wizard (recommended) | `npm run setup` | First install; it writes config and deployment files. |
| Manual | `npm run bootstrap` then edit `config/factory.config.json` | You already know the policy you want to write. |
| Verify only | `npm run check` | You changed lanes or want to prove both reviewers start. |

All paths end with `npm run poll -- --dry-run`, then `npm run poll`.
