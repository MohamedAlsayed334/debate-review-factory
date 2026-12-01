# Task 00 — Foundation (Done)

## Files Created / Updated
- `README.md` (updated, 7 lines)
- `package.json` (created)
- `.gitignore` (created)
- `docs/owner-checklist.md` (created)
- `reports/.gitkeep` (created)
- `reports/00-done.md` (created)

## VERIFY FIRST Outputs

```text
$ node --version
v24.22.2

$ git --version
git version 2.53.0

$ gh --version
gh version 2.103.2 (2026-10-23)
https://github.com/cli/cli/releases/tag/v2.103.2

$ gh auth status
github.com
  ✓ Logged in to github.com account MohamedAlsayed-plus (/home/ubuntu/.config/gh/hosts.yml)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

$ gh api user --jq .login
MohamedAlsayed-plus

$ which agy opencode
/home/ubuntu/.local/bin/agy
/home/ubuntu/.opencode/bin/opencode
```

## Acceptance Checks

1. `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"` exits 0:
   ```text
   $ node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))" && echo "EXIT=0"
   EXIT=0
   ```
   **PASS**

2. `git check-ignore config/factory.config.json` prints the path:
   ```text
   $ git check-ignore config/factory.config.json
   config/factory.config.json
   ```
   **PASS**

3. All VERIFY FIRST commands succeeded and are in this report:
   **PASS**

4. Human confirmed owner items 1-4:
   - Initial reply:
     > 1- yes the repo i collaborate with you in is https://github.com/MohamedAlsayed334/test.git
     > 2- yes in test repo it's like that
     > 3- yes the mohamedalsayed-plus is auth here
     > 4- yes both installed
   - Also verified via `gh api` that `MohamedAlsayed-plus` has `push: true` on both `MohamedAlsayed334/debate-review-factory` and `MohamedAlsayed334/test`:
     ```text
     $ gh api repos/MohamedAlsayed334/debate-review-factory --jq '.permissions'
     {
       "admin": false,
       "maintain": false,
       "pull": true,
       "push": true,
       "triage": true
     }
     $ gh api repos/MohamedAlsayed334/test --jq '.permissions'
     {
       "admin": false,
       "maintain": false,
       "pull": true,
       "push": true,
       "triage": true
     }
     ```
   - Follow-up reply confirming item 2 on the factory repo and login/auth for `opencode` and `agy`:
     > opencode i use the free usage and agy is auth right and the item 2 done
   **PASS**

## Git / PR
- Branch: `task/00-foundation`
- Commit message: `task 00: foundation`
- Commit hash & PR URL: recorded upon commit and PR creation (this file is included in the single task commit; no force-push allowed per AGENTS.md section 1 rule 7).
