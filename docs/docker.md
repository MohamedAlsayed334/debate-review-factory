# Docker isolation

Back to [documentation index](USAGE.md) · Previous: [GitHub App identity](github-app.md) ·
Next: [Commands and environment](commands.md)

By default (`sandbox.mode: "host"`), reviewer CLIs run directly on the host with the service user's
environment. For stronger isolation, run the review inside a disposable container:

```json
"defaults": {
  "sandbox": {
    "mode": "docker",
    "image": "debate-review-sandbox:latest",
    "network": "none",
    "extraMounts": [
      "/home/reviewer/.config/delegate-skills:/home/node/.config/delegate-skills:ro",
      "/home/reviewer/.claude:/home/node/.claude:ro"
    ]
  }
}
```

Build the shipped image from the repository root:

```bash
docker build -t debate-review-sandbox:latest .
```

The image is based on `node:24-slim`, runs as the non-root `node` user, installs `git` and the
`debate-review`/`delegate-skills` skills, and deliberately contains **no `gh` CLI and no GitHub
credentials**. The shipped image does not include the reviewer CLIs themselves; if your chosen CLIs are not
present, build a derived image that installs them and set `defaults.sandbox.image` to that image.

## What the host and container each do

Host:

1. Resolves the PR head and base SHA.
2. Creates a disposable clone of the PR head, fetches the base commit, and strips untracked agent config
   (`.claude`, `.codex`, `.opencode`, `opencode.json`, `.mcp.json`, `.cursor`, `.gemini`, `.pi`,
   `.grok`, `.vscode/mcp.json`, etc.).
3. Mounts the clone **read-only** at `/work` and a per-run output directory at `/out`.
4. Runs the container as
   `node /opt/skills/debate-review/scripts/review-pr.mjs --local --repo-dir /work --base <baseSha> --main-lane <lane> --debate-lane <lane> --out-dir /out --timeout <stageTimeoutSec>s`.
5. Reads `/out/run.json` and posts one `COMMENT` review with the host's `gh` credentials. In dry-run
   mode it prints the body and inline comments instead.
6. Before posting, checks for the marker `<!-- debate-review head=<sha>` so the same head is not reviewed
   twice.

Container hardening:

- read-only root filesystem;
- `/work` read-only;
- only `/out` writable, plus a `tmpfs` at `/tmp` with `noexec,nosuid`;
- `--cap-drop=ALL`;
- `--security-opt=no-new-privileges`;
- `--init`;
- no `gh` binary and no GitHub token.

## Keeping GitHub tokens out of the container

The host removes `GH_TOKEN`, `GITHUB_TOKEN`, `FACTORY_CONFIG`, and GitHub credential variables (`GH_*`,
`GITHUB_*`, `GIT_CONFIG_*`, `GIT_ASKPASS`, `SSH_AUTH_SOCK`) before spawning Docker, and sanitizes
secret-looking keys. Host environment is not forwarded wholesale; only `profiles.*.env` (sanitized)
becomes container environment. The container never receives the GitHub token used for checkout or
posting.

`profiles.*.env` is not a secret channel: config validation rejects keys containing `TOKEN`,
`SECRET`, `PASSWORD`, `KEY`, or `CREDENTIAL`, and Docker applies its own secret-key filter again before
passing environment. Authenticate reviewer CLIs by mounting their config/auth files with `extraMounts`.

## `extraMounts` rules

- Format: `hostPath:containerPath[:ro|rw]`.
- Both paths must be absolute.
- Mount mode, if present, must be `ro` or `rw`.
- GitHub credential paths are rejected: `.git-credentials`, `.config/gh`, and any path containing
  `GH_TOKEN` or `GITHUB_TOKEN`.
- Mounts are validated even when `mode` is `host`, but they are only applied in Docker mode.

For the default image, the container user is `node` with home `/home/node`. Mount the global lane file so
`review-pr.mjs` can resolve lane names inside the container, and mount only the CLI config/auth the
reviewers need. Prefer `:ro`; use `:rw` only if a CLI must refresh its own auth state. If you use a
custom image with a different user/home, adjust the container paths.

`network` is optional. If omitted, Docker uses its default bridge networking. Set `"network": "none"` to
disable egress, but most hosted model CLIs need network access. The validator allows only letters,
digits, dot, dash, underscore, and colon in the network name.

Docker isolation is optional and does not replace normal host hygiene: use a dedicated service user, keep
the Docker socket restricted, and remember that membership in the `docker` group is effectively
root-equivalent on many systems.

## Requirements and limitations

Docker mode needs the host to create the PR checkout under the host's `os.tmpdir()` and then let
`dockerd` see that same path. Under systemd, set `PrivateTmp=false` in the poller unit (the shipped
`systemd/debate-review-poller.service` and generated unit already do); with `PrivateTmp=true`, the
container runtime cannot see the host-visible `/tmp` clone.

Next: [Commands and environment](commands.md).
