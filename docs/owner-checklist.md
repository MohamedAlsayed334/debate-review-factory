# Owner Checklist

Before continuing with setup and automated reviews, please confirm each of the following prerequisites is complete:

- [x] 1. VPS GitHub account (`MohamedAlsayed-plus`) is a collaborator with WRITE on the factory repo and on every repo to be reviewed (`MohamedAlsayed334/debate-review-factory` and `MohamedAlsayed334/test`).
- [x] 2. On the factory repo, a branch ruleset on `main`: require pull request before merging, block force pushes.
- [x] 3. `gh auth login` done on the VPS as the VPS account (classic token with `repo` scope is expected; a fine-grained token cannot reach repos owned by another user).
- [x] 4. `agy` and `opencode` are installed AND logged in on the VPS.
