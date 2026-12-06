# Commands and environment

Back to [documentation index](USAGE.md) · Previous: [Docker isolation](docker.md) ·
Next: [Troubleshooting](troubleshooting.md)

## Commands

```bash
npm run setup             [-- --config PATH --skip-bootstrap --skip-systemd]
npm run bootstrap         [-- --check-only --update --config PATH]
npm run check             [-- --config PATH (--profile NAME | --main-lane LANE --debate-lane LANE) --timeout DUR]
npm run poll              [-- --dry-run --watch --interval SEC --config PATH]
npm run poll:watch        [-- --interval SEC --dry-run --config PATH]
npm run poll:watch:bg     [-- --interval SEC --dry-run --config PATH]
npm run poll:watch:status
npm run poll:watch:stop
npm run ci                [-- --repo OWNER/REPO --pr N --dry-run --config PATH]
npm test
```

What each one is for:

| Command | Purpose | Writes anything? |
| --- | --- | --- |
| `npm run setup` | Interactive wizard: skills, lanes, profiles, repos, deployment files. | Writes config, global lanes, and `generated/`. |
| `npm run bootstrap` | Install/verify skills, tools, config, and lane references. | Installs skills only when missing or `--update`. |
| `npm run check` | Run the installed skill's `review-pr.mjs --check` per profile. | No repo/config/state writes; writes only temp check artifacts under `/tmp`. Prints `ok`/`FAIL` per role. |
| `npm run poll` | Poll open PRs and review them (one-shot by default, or continuous with `--watch`). | Posts reviews/statuses and writes `state/` (unless `--dry-run`). |
| `npm run poll:watch` | Run `poll` continuously in the foreground (default 180s). | Posts reviews/statuses and writes `state/` (unless `--dry-run`). |
| `npm run poll:watch:bg` | Start `poll:watch` detached in the background. | Writes `state/poll-watch.pid`, `poller.log`, and `state/`. |
| `npm run poll:watch:status` | Check whether the detached background watcher is running. | No. |
| `npm run poll:watch:stop` | Stop the detached background watcher (`SIGTERM`). | Removes `state/poll-watch.pid`. |
| `npm run ci` | Review one PR from CI. | Posts reviews/statuses and writes `state/`. |
| `npm test` | Run the `node:test` suites. | No (tests must use `/tmp` paths). |

Direct entry points are also available:

```bash
node bootstrap/install.mjs --help
node bootstrap/check-lanes.mjs --help
node setup/wizard.mjs --help
node poller/poll.mjs --help
node ci/ci-run.mjs --help
```

`npm run install-skills` does not exist. Use `npm run bootstrap` (or `npm run setup`) to install
skills.

## Environment variables

| Variable | Used by | Meaning |
| --- | --- | --- |
| `FACTORY_CONFIG` | setup, bootstrap, check, poll, ci | Config path. Defaults to `./config/factory.config.json`. |
| `REVIEW_PR_SCRIPT` | review-pr.mjs resolution (bootstrap, check, and host review) | Fallback `review-pr.mjs` path when `defaults.reviewScript` is not set. |
| `DELEGATE_SKILLS_DIR` | skill discovery, Docker | Root containing installed skills. The Docker image sets it to `/opt/skills`. |
| `FACTORY_REPO` | ci | Target `OWNER/REPO`. |
| `FACTORY_PR` | ci | Target PR number. |
| `GITHUB_REPOSITORY` | ci | Repository fallback provided by GitHub Actions. |
| `GITHUB_EVENT_PATH` | ci | Event JSON fallback for repo and PR number. |
| `XDG_CONFIG_HOME` | delegate-skills | Changes where the global lane file lives (`$XDG_CONFIG_HOME/delegate-skills/config.json`). |

Next: [Troubleshooting](troubleshooting.md).
