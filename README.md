# debate-review-factory

Portable automated two-model PR review service powered by [`debate-review`](https://github.com/amElnagdy/review-skills) and [`delegate-skills`](https://github.com/amElnagdy/delegate-skills).

## Features
- **Works with any two reviewer lanes/models** (e.g. two `opencode` models, `agy` + `opencode`, `claude` + `codex`, etc.).
- **Per-repo triggers**: `poll` (systemd timer) or `ci` / `both` (with atomic commit deduplication).
- **Per-profile actions**: `comment` only or `block` merges via GitHub Commit Status.
- **Safety filters**: trusted `authors` allowlist, non-draft, non-fork, `maxChangedFiles` (configurable `onTooLarge`: `warn` or `block` independently of `onFindings`, plus split advice PR comment), `dailyLimit`, debounce + cancel stale review on new commits.
- **Portable anywhere**: `npm run bootstrap` installs required skills and verifies local tools and configured lanes on any machine.

## Quick Start
```bash
git clone <this-repo>
cd debate-review-factory
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
# edit config/factory.config.json (keep it inside config/ or set defaults.stateDir explicitly)
npm run poll -- --dry-run
```

## Security note
Use a dedicated VPS/service user and least-privilege GitHub credentials, because the configured reviewer CLIs run with the service user's environment while inspecting PR diffs.
