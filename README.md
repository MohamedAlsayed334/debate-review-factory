# debate-review-factory

Portable automated two-model PR review service powered by [`debate-review`](https://github.com/amElnagdy/review-skills) and [`delegate-skills`](https://github.com/amElnagdy/delegate-skills).

## Features
- **Works with any two reviewer lanes/models** (e.g. two `opencode` models, `agy` + `opencode`, `claude` + `codex`, etc.).
- **Interactive setup wizard (`npm run setup`)**: installs required skills if missing, discovers installed CLIs/models, creates/selects any two lanes, configures profiles/repos/identity, and generates ready-to-use `systemd` + CI workflow files.
- **Per-repo triggers**: `poll` (systemd timer), `ci` (GitHub Actions self-hosted runner via `ci/ci-run.mjs`), or `both` with atomic commit deduplication.
- **Per-profile & per-repo policies**: `onFindings` (`comment` | `block`), `onTooLarge` (`warn` | `block`, independently of `onFindings`, plus split advice PR comment), trusted `authors` allowlist, non-draft, non-fork, `dailyLimit`, debounce + cancel stale review on new commits.
- **Optional GitHub identity**: `gh` CLI login by default, or optional `github-app` (RS256 JWT installation token + Checks API `neutral` on `too-large: warn`).

## Quick Start (any VPS or PC)
Run setup as the **same OS user** that will run the `systemd` timer or self-hosted GitHub Actions runner so `~/.agents/skills`, `~/.config/delegate-skills`, and `.pem` files share the same permissions:
```bash
git clone <this-repo>
cd debate-review-factory
npm run setup
npm run poll -- --dry-run
```

Or run bootstrap & manual config separately:
```bash
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
npm run poll -- --dry-run
```

## Optional GitHub App permissions
If you choose `identity.mode = "github-app"`, grant the App only these repository permissions:
- **Contents**: Read-only (to clone PR branches)
- **Pull requests**: Read & write (to post review comments and too-large split advice)
- **Checks**: Read & write (to publish `debate-review` check runs, including `neutral` on oversized PRs)

## Security note
Use a dedicated VPS/service user and least-privilege GitHub credentials (`gh` account or scoped GitHub App), because the configured reviewer CLIs run with the service user's environment while inspecting PR diffs.
