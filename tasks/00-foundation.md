# Task 00 — Foundation

Goal: repo skeleton, owner prerequisites documented, VPS ready. No logic yet.

## ASK THE HUMAN FIRST (owner-only, an agent cannot do these)
Write these into `docs/owner-checklist.md` and ask the human to confirm each is done:
1. VPS GitHub account is a collaborator with WRITE on the factory repo and on every repo to be reviewed.
2. On the factory repo, a branch ruleset on `main`: require pull request before merging, block force pushes.
3. `gh auth login` done on the VPS as the VPS account (classic token with `repo` scope is expected; a fine-grained token cannot reach repos owned by another user).
4. agy and OpenCode are installed AND logged in on the VPS.

## VERIFY FIRST (paste outputs)
```
node --version          # must be v18 or higher, else STOP
git --version           # must be 2.31 or higher, else STOP
gh --version
gh auth status          # must show logged in, else STOP
gh api user --jq .login # record the VPS account login
which agy opencode      # record paths; missing one = STOP
```

## Files
`README.md`, `package.json`, `.gitignore`, `docs/owner-checklist.md`, `reports/.gitkeep`

## Steps
1. `package.json`: `{"name":"debate-review-factory","private":true,"type":"module","scripts":{"test":"node --test test/"}}` — no dependencies.
2. `.gitignore` must contain: `node_modules/`, `config/factory.config.json`, `state/`, `*.log`, `.env`.
3. `README.md`: 15 lines max: what it is, link to `docs/plan.md`, "agents: read AGENTS.md".
4. Write `docs/owner-checklist.md` with the four owner items above as checkboxes.

## Acceptance checks
- `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"` exits 0.
- `git check-ignore config/factory.config.json` prints the path.
- All VERIFY FIRST commands succeeded and are in the report.
- Human confirmed owner items 1-4 (quote their answer in the report).

## Do NOT
Install any npm package. Create any directory not in AGENTS.md section 3.
