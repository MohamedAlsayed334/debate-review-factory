# Task 06 — Docker isolation (SPIKE: research and report, build NOTHING until the human decides)

Goal of the final system: each review pass runs in a throwaway container: read-only filesystem, not root, no capabilities, no GitHub token, no SSH agent, no Docker socket, one model login only.

## Why this is a spike
`review-pr.mjs` currently runs all three passes AND posts from the host with the host's `gh` login. It needs a live PR even in `--dry-run`. Putting the whole script in a container would put a GitHub token inside it, which breaks the rule. The agent must find out what is possible without guessing.

## Questions to answer (read the real files; quote line numbers)
1. In `review-pr.mjs`, which function fetches the PR, which runs each pass, which posts? Can the passes run with a pre-fetched diff and no network access to GitHub?
2. How does each relay (`agy`, `opencode`) authenticate: files, env vars, keychain? Can that login be mounted read-only into a container?
3. Do the relays work inside a container without a TTY and with a read-only root filesystem (needs a writable tmpfs for caches)?
4. Is there any way to keep the posting step outside the container while still using the existing posting code? If it needs a change to `review-pr.mjs`, that is a fork or upstream PR: list the minimal diff.
5. Cost: time added per pass, image size.

## Deliverable
`docs/docker-spike.md`: answers with evidence, 2 or 3 concrete options with tradeoffs, one recommendation. Then ASK THE HUMAN to choose. Do not write Dockerfiles or code in this task.

## Acceptance
The human replies with a decision. If the decision is "build it", the human (or Claude) writes a new, exact task 06b first. Do not improvise it.
