# Task 05 — Interactive setup wizard

Goal: `node setup/factory-setup.mjs` is a menu (arrow keys, space, enter) that creates and edits `config/factory.config.json`. It lists the agents installed on the VPS so the human can pick them and a model, and it can edit existing repos and profiles later.

## Dependency exception (the ONLY allowed npm dependency)
`@clack/prompts`. Install with an exact pinned version: first run `npm view @clack/prompts versions --json` and pick a version published at least 14 days ago; run `npm install --save-exact @clack/prompts@<that version>`. Commit `package-lock.json`. If the install fails = STOP.

## VERIFY FIRST
- Find and run delegate-setup's discovery: `find ~ -path '*delegate-setup/scripts/discover.mjs'` then `node <path> --help` and a real run. Paste the real output. Record the JSON shape (agent names, versions, models, read-only support).
- `node <review-pr.mjs> --check --help` and the main `--help`: confirm `--check` can be combined with `--main X --debate Y`. If NOT combinable = STOP and ASK THE HUMAN how to validate a profile.
- `<delegate-setup>/references/schema.md` + SKILL.md: how to create or change a lane from a script. The wizard must call delegate-setup's own scripts (e.g. `lane.mjs` / `config.mjs`) to create lanes. NEVER hand-write the lane file.

## Files
`setup/factory-setup.mjs`, `setup/lib/discover.mjs`, `setup/lib/prompts.mjs`, `setup/lib/configEdit.mjs`, `test/wizard.test.mjs`, `test/fixtures/discover-output.json`, `docs/plan.md` (add a "Wizard" section)

## Main menu
```
What would you like to do?
  Add a repo
  Edit a repo's settings
  Edit a profile (models)
  Set global defaults
  List / remove repos
  Quit
```
## Flows (every flow ends by showing a diff of the config and asking "Write this? (y/N)"; write nothing without yes; write atomically via temp file + rename; keep one backup `factory.config.json.bak`)
- **Set global defaults** (first run asks this automatically if no config exists): `reviewScript` (default = the path found in task 01, must exist), `stateDir` (create dir), `maxChangedFiles` (150), `dailyLimit` (10), `debounceSec` (120), `maxAttempts` (3), `reviewTimeoutSec` (2700).
- **Add a repo**: pick from `gh repo list --limit 100 --json nameWithOwner,isPrivate` (private only; warn on public) or type `owner/name`; profile = pick existing or "Create new profile"; trigger poll/ci/both; authors (multi-select of the repo's collaborators from `gh api repos/R/collaborators --jq '.[].login'`, plus free text; the VPS account is pre-selected); optional per-repo limit overrides (default: skip). If trigger includes `ci`: print the caller workflow from `templates/caller-workflow.yml` and the "CI runner" steps from `docs/runner-setup.md`; offer to open a PR adding the file with `gh` ONLY if the human says yes.
- **Create profile**: name; main agent = single-select of discovered agents that support read-only (hide the rest; show why hidden in a note); model = single-select from the discovered list if present else typed text (OpenCode requires one); same for debate agent; if both agents are the same, show a warning and require explicit confirmation; `onFindings` comment/block; optional `env` entries (reject secret-looking keys); then create the two lanes through delegate-setup's scripts, then run the `--check` validation. If validation fails: do not save, show the error, offer to go back.
- **Edit a profile**: choose profile; if more than one repo uses it, list those repos and ask: "Change for all N repos" or "Only for <repo> (creates a copy named <profile>-<repo>)". Then same prompts as create. Re-run the validation before saving.
- **Edit a repo's settings**: change profile/trigger/authors/limits. If trigger changes from non-ci to ci: show the runner + caller-workflow steps. From ci to non-ci: tell the human to remove `.github/workflows/debate-review.yml` (offer to open a PR). Never delete anything remote without a yes.
- **List / remove**: table of repos; removing asks for confirmation; does not touch remote repos or state.
- Ctrl+C anywhere: exit without writing.

## Non-interactive mode (for tests)
`node setup/factory-setup.mjs --answers answers.json` runs a flow from a JSON file of pre-made answers, no prompts, and `--yes` skips the write confirmation. This is the ONLY way tests drive the wizard.

## Tests
With `--answers` and a fake discover output: add repo; create profile (agents hidden when not read-only); edit shared profile "only this repo" creates a copy and repoints one repo; secret-looking env key rejected; same-agent warning blocks without confirmation; invalid config never written; backup file created. Result files must pass `loadConfig` from task 02.

## Acceptance checks
- `node --test test/` passes.
- Human runs the real wizard on the VPS, adds the test repo with agy + OpenCode, then edits the profile to a different model, then edits the repo trigger. Every step is shown in a terminal recording or pasted transcript.
- After the edit, the next poller run uses the new profile (log shows the new lane names).

## Do NOT
Hand-write lane config. Add dependencies other than `@clack/prompts`. Write a token anywhere. Offer public repos without a warning.
