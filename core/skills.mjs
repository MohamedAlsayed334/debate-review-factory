import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Return existing directories where `skills` CLI installs global skills. */
export function skillRoots() {
  const candidates = [
    process.env.DELEGATE_SKILLS_DIR,
    path.join(os.homedir(), '.agents', 'skills'),
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills'),
  ];
  return [...new Set(candidates.filter(Boolean))].filter((dir) => fs.existsSync(dir));
}

/** Find a file inside an installed skill directory, or return null. */
export function findSkillFile(skillName, relPath) {
  for (const root of skillRoots()) {
    const candidate = path.join(root, skillName, relPath);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Resolve the path to `debate-review/scripts/review-pr.mjs`. */
export function resolveReviewScript(configuredPath) {
  if (configuredPath) return configuredPath;
  if (process.env.REVIEW_PR_SCRIPT) return process.env.REVIEW_PR_SCRIPT;
  return findSkillFile('debate-review', path.join('scripts', 'review-pr.mjs'));
}
