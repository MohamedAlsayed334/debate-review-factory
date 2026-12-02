# Minimal, non-root reviewer image for `sandbox.mode: "docker"`.
# The container has the debate-review + delegate-skills scripts but deliberately no `gh`
# CLI and no GitHub credentials: the host does checkout prep, review posting, and statuses.
FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Install the same skills the host uses. `skills` writes under the invoking user's home,
# so install as root and copy the result into a stable, node-owned path for the runtime user.
RUN npx --yes skills add amElnagdy/review-skills -g -s debate-review -a '*' -y \
  && npx --yes skills add amElnagdy/delegate-skills -g -s '*' -a '*' -y \
  && mkdir -p /opt/skills \
  && cp -a /root/.agents/skills/. /opt/skills/ \
  && chown -R node:node /opt/skills

ENV DELEGATE_SKILLS_DIR=/opt/skills

USER node
WORKDIR /work

# The runner supplies the command explicitly:
#   node /opt/skills/debate-review/scripts/review-pr.mjs --local ...
