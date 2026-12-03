# Getting started

Back to [documentation index](USAGE.md) · Next: [Configuration](configuration.md)

This page takes you from a fresh clone to a real review.

## Prerequisites

- Node.js **>= 18** (`node --version`).
- `git` and the GitHub CLI `gh`.
- `gh auth status` succeeds, or you plan to use `identity.mode: "github-app"` (see
  [GitHub App identity](github-app.md)).
- At least two **read-only-capable** reviewer CLIs installed and logged in, for example `opencode`,
  `agy`, `claude`, `codex`, `copilot`, `grok`, or `pi`. The setup wizard only offers CLIs that
  advertise a read-only mode.
- Optional: Docker, if you want `defaults.sandbox.mode: "docker"` (see [Docker isolation](docker.md)).
- A dedicated OS user on the VPS. Run setup, the systemd timer, and the self-hosted runner as the
  **same user** so they share `~/.agents/skills`, `~/.config/delegate-skills`, `gh` auth, the config
  file, and the state directory.

Do not run `npm run setup` with `sudo`. The generated systemd unit uses the user who ran setup, and
files are written with user-only permissions.

## Path A — interactive setup (recommended)

```bash
git clone https://github.com/MohamedAlsayed334/debate-review-factory.git
cd debate-review-factory
npm run setup
```

`npm run setup` is interactive and does the following, in order:

1. **Bootstraps the host.** Unless you pass `--skip-bootstrap`, it runs `bootstrap/install.mjs`, which:
   - checks Node.js >= 18, `git`, and `gh`;
   - installs the `debate-review` skill from `amElnagdy/review-skills` and `delegate-skills` from
     `amElnagdy/delegate-skills` globally if they are missing, using `npx skills add`;
   - discovers installed reviewer CLIs and their models;
   - loads configured delegate lanes;
   - validates an existing factory config and confirms every profile references a configured lane.
2. **Discovers read-only reviewer CLIs.** It keeps only CLIs whose discovery report includes
   `readOnly`.
3. **Loads global lanes.** It reads only the global `~/.config/delegate-skills/config.json` (or
   `$XDG_CONFIG_HOME/delegate-skills/config.json`). Repository-local `.delegate/config.json` files are
   intentionally ignored.
4. **Asks for identity.** `gh` CLI account (default) or an optional GitHub App.
5. **Creates profiles.** For each profile you pick or create a main lane and a debate lane, optional
   model/effort/variant dials, `onFindings`, `onTooLarge`, whether to post the too-large split-advice
   comment, and the optional `contested`/`minConfidence` policy. It offers to run
   `review-pr.mjs --check` to test both lanes.
6. **Configures repositories.** It lists repos with `gh repo list`, lets you multi-select, assigns a
   profile, trigger (`poll`, `ci`, or `both`), allowed authors, and `maxChangedFiles`. If any repo uses
   CI, it also asks for the self-hosted runner label.
7. **Saves the factory config.** It writes `config/factory.config.json` by default, with mode `0600`.
   An existing config is validated first and can be edited or replaced after confirmation. Use
   `--config <path>` or `FACTORY_CONFIG` to choose another path.
8. **Generates deployment files.** For poll/both repos it writes
   `generated/systemd/debate-review-poller.service` and `.timer`. For ci/both repos it writes
   `generated/debate-review.yml`. It then prints the exact next commands.

Lane definitions are saved through `delegate-setup` into the **global**
`~/.config/delegate-skills/config.json`. The factory config stores only lane names (`review-main`,
`review-debate`, or whatever you chose). That separation is what lets `review-pr.mjs` resolve the same
lanes in any cloned repo.

What setup writes:

| Path | Purpose |
| --- | --- |
| `config/factory.config.json` | Factory policy: defaults, identity, profiles, repos. Mode `0600`; gitignored. |
| `~/.config/delegate-skills/config.json` | Global lane definitions used by `review-pr.mjs`. |
| `generated/systemd/debate-review-poller.service` | systemd oneshot poller unit (poll/both only). |
| `generated/systemd/debate-review-poller.timer` | 3-minute poller timer (poll/both only). |
| `generated/debate-review.yml` | Ready-to-copy CI workflow (ci/both only). |
| `state/` | Claims, result JSON, skill `.run/` artifacts, and state used to compute `dailyLimit`. Directories request mode `0700`; gitignored. Default is `<project>/state`. |

All of these paths are relative to the directory where you run setup, except the global lanes file. Do
not move the factory after generating systemd/CI files without regenerating them: the generated files
contain absolute paths.

## Path B — manual bootstrap instead of the wizard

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

`--check-only` verifies skills, CLIs, and config without installing anything. `--update`
reinstalls/updates the skills.

`npm run bootstrap` verifies that every lane referenced by a profile exists in the global lane map. Core
config validation does not read the global lane file, so a config can be syntactically valid while
referencing a lane that is not installed; bootstrap catches that.

## Preview, then run for real

```bash
npm run poll -- --dry-run   # preview only: posts nothing
npm run poll                # real run: posts reviews and statuses on GitHub
```

`npm run poll -- --dry-run`:

- fetches open PRs and evaluates eligibility;
- runs the reviewers with dry-run semantics (host mode) or runs the sandbox and prints the resulting
  review (Docker mode);
- prints review bodies and inline comments to the terminal (host mode prints only the last 2000
  characters of reviewer stdout; Docker mode prints the full body and comments);
- **does not** post a review, status, or too-large comment, write a `.result.json`, enforce
  `dailyLimit`, or wait for `debounceSec`;
- **does** take the short-lived per-head claim (so a concurrent run wins with `claimed-elsewhere`) and
  writes reviewer artifacts under `<stateDir>/…/<sha>.run/`.

`npm run poll` is the real run. It claims each eligible head SHA, runs the review, posts one PR review,
publishes the `debate-review` status (and the deduplicated split-advice comment when configured), and
records state so the same head is not reviewed twice.

**Why the `--`?** `npm run <script> -- <args>` is npm's documented way to forward arguments to the
script rather than let npm interpret them. `npm run poll -- --dry-run` reliably passes `--dry-run` to
`poller/poll.mjs`; without the separator, npm can consume the flag itself depending on the npm version.
The same pattern applies to every documented script flag, for example
`npm run ci -- --repo OWNER/REPO --pr 123 --dry-run`.

## Check both lanes before a PR waits on them

```bash
npm run check
npm run check -- --profile strict
npm run check -- --main-lane review-main --debate-lane review-debate
```

`npm run check` runs the installed skill's own `review-pr.mjs --check` once per configured profile (or
one profile with `--profile`), streams its output live, and exits non-zero if any lane fails. The skill
starts each reviewer on a one-line read-only brief and owns the same-implementer warning; the factory
prints that output unchanged and never re-detects reviewer identity itself. Pass
`--main-lane`/`--debate-lane` to check a pair without reading the factory config.

## Next steps

- Write or adjust policy: [Configuration](configuration.md).
- Install the timer or CI workflow and set the merge gate: [Deployment](deployment.md).
