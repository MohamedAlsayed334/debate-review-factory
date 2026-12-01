# Task 04 — Merge gate (commit status `debate-review`)

Goal: after a review, GitHub shows a status on the PR head commit. With a required-status rule, bad PRs cannot be merged.

## Decided mapping (profile `onFindings` + review result)
| Situation | Commit status state | description (<=140 chars) |
|---|---|---|
| review started | `pending` | `debate-review running` |
| done, no P0/P1, any onFindings | `success` | `no blocking findings (N P2)` |
| done, P0/P1 present, onFindings `block` | `failure` | `X P0, Y P1 blocking findings` |
| done, P0/P1 present, onFindings `comment` | `success` | `X P0, Y P1 found (comment-only mode)` |
| skipped because too large | `success` | `not reviewed: too large (N files)` |
| review failed after maxAttempts | `error` | `review failed, see logs` |
| superseded by a newer commit | (do nothing) | |
GitHub commit statuses have no "neutral"; that is why too-large maps to `success` with a clear description.

## VERIFY FIRST
- Read `skills/debate-review/references/schema.md` (find it with `find ~ -path '*debate-review/references/schema.md'`) and `references/comment-format.md`. Paste the part that describes the FINAL result document and how P0/P1/P2 are counted.
- Open `test/fixtures/review-run-example/` from task 01. Identify the exact JSON field(s) holding the findings and their levels. Write them into the report. If the final document does not expose levels clearly = STOP and ASK THE HUMAN.
- `gh api -X POST repos/<test repo>/statuses/<a real sha> -f state=pending -f context=debate-review-test -f description=test` works with the VPS account. If 403/404 = STOP.

## Files
`core/status.mjs`, edits to `core/review.mjs` (calls only), `test/status.test.mjs`, `test/fixtures/**`, `docs/owner-checklist.md` (add the ruleset step)

## Contracts
- `core/status.mjs`: `export function summarizeReview(resultJson)` PURE: returns `{p0, p1, p2}` from the fixture-verified fields. `export function decideStatus({outcome, counts, onFindings, changedFiles})` PURE: returns `{state, description}` or `null` per the table. `export async function setStatus({repo, sha, state, description})` uses `gh api -X POST repos/{repo}/statuses/{sha} -f state=... -f context=debate-review -f description=...`. Truncate description to 140 chars. Failures to set status are logged, never thrown.
- Where the result JSON is found: the cache dir `~/.cache/debate-review/<owner>__<repo>/<N>/<head>/` (confirm in VERIFY FIRST). `core/review.mjs` reads the final document from there after exit code 0.
- Order in `reviewIfEligible`: set `pending` after claiming; after the run set the final status for the sha that was reviewed; on `skipped too-large` set the success status; on `superseded` set nothing.

## Tests
Table-driven `decideStatus` test with every row above. `summarizeReview` test on the real fixture from task 01 plus 2 hand-made fixtures (0 findings; 1 P0). `setStatus` with fake `gh` records the exact arguments.

## Acceptance checks
- `node --test test/` passes.
- Real PR with a seeded obvious bug and profile `block`: status goes pending -> failure (paste `gh api repos/R/commits/SHA/status --jq .statuses`).
- Real PR with a clean change: pending -> success.
- ASK THE HUMAN to add, on the test repo, a ruleset "Require status checks" with context `debate-review`, then confirm the merge button is blocked on the failing PR (human confirms).

## Do NOT
Use the Checks API. Set a status on a sha that was not the one reviewed. Treat a missing counts field as zero (treat it as an error => status `error`).
