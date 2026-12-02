# debate-review-factory

Portable automated two-model PR review service powered by [`debate-review`](https://github.com/amElnagdy/review-skills) and [`delegate-skills`](https://github.com/amElnagdy/delegate-skills).

## Features
- **Works with any two reviewer lanes/models** (e.g. two `opencode` models, `agy` + `opencode`, `claude` + `codex`, etc.).
- **Per-repo triggers**: `poll` (systemd timer), `ci` (self-hosted runner), or `both` with atomic commit deduplication.
- **Per-profile actions**: `comment` only or `block` merges via GitHub Commit Status / Checks API.
- **Safety filters**: trusted `authors` allowlist, non-draft, non-fork, `maxChangedFiles` (configurable `warn` vs `block`), `dailyLimit`, debounce + cancel stale review on new commits.
- **Portable anywhere**: `npm run bootstrap` installs required skills and verifies local tools on any machine.

## Quick Start
```bash
git clone <this-repo>
cd debate-review-factory
npm run bootstrap
cp config/factory.config.example.json config/factory.config.json
# edit config/factory.config.json (or use setup wizard once added)
npm run poll -- --dry-run
```
