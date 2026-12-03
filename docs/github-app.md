# GitHub App identity

Back to [documentation index](USAGE.md) · Previous: [Deployment](deployment.md) ·
Next: [Docker isolation](docker.md)

By default the factory uses the `gh` CLI account. For a bot identity and Check Runs, use a GitHub App:

```json
"identity": {
  "mode": "github-app",
  "appId": "123456",
  "installationId": "78901234",
  "privateKeyPath": "/etc/debate-review-factory/app.pem"
}
```

`appId` and `installationId` may be positive integers or numeric strings; they are normalized to
strings. `privateKeyPath` must be absolute. The setup wizard accepts `~` and expands it before saving.
With `mode: "gh"`, no other identity keys are allowed; with `mode: "github-app"`, all three App fields
are required.

## Minimal repository permissions

Grant the App only:

| Permission | Access | Why |
| --- | --- | --- |
| **Contents** | Read | Clone/fetch PR branches and base commits. |
| **Pull requests** | Read & write | Post the review, inline comments, and too-large split advice. |
| **Checks** | Read & write | Create/update the `debate-review` check run, including `neutral` on `too-large: warn`. |

Metadata read is implied by GitHub. Install the App on every repository or organization the factory
reviews.

## Private key handling

- Store the `.pem` outside the repository, e.g. `/etc/debate-review-factory/app.pem` or the service user's
  home.
- Restrict it to the service user: `chmod 600 app.pem` and `chown <service-user> app.pem`.
- `.pem` files are gitignored, but never rely on that alone; keep the key off the repo checkout entirely.
- The key is read only to sign short-lived RS256 JWTs. It is never logged or written into state.

## Token behavior

The factory creates a 9-minute App JWT, exchanges it for an installation access token, and caches the
token. It refreshes when less than five minutes remain and refreshes again before publishing the final
status, so long reviews do not fail on token expiry. Credentials are supplied to `gh`/`git` through
environment variables (`GH_TOKEN` plus `GIT_CONFIG_*` credential-helper settings); the factory does not
rewrite `~/.gitconfig`.

`gh` is still used as the HTTP client, so the binary must be installed, but the App installation token
supplies the credentials for factory operations. In `github-app` mode, an already-reviewed head and a
`too-large: warn` result use a `neutral` check conclusion; other success outcomes use `success`.

Next: [Docker isolation](docker.md) · See also: [Merge gate](deployment.md#merge-gate).
