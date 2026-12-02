/**
 * Pure PR eligibility check against repo policy.
 * @returns {{ ok: true } | { ok: false, reason: 'draft' | 'fork' | 'author-not-allowed' | 'too-large' }}
 */
export function checkEligible(pr, repoCfg) {
  if (pr.isDraft) {
    return { ok: false, reason: 'draft' };
  }
  if (pr.isCrossRepository) {
    return { ok: false, reason: 'fork' };
  }
  const login = pr.author?.login?.toLowerCase();
  const allowed = new Set(repoCfg.authors.map((a) => a.toLowerCase()));
  if (!login || !allowed.has(login)) {
    return { ok: false, reason: 'author-not-allowed' };
  }
  if (typeof pr.changedFiles === 'number' && pr.changedFiles > repoCfg.limits.maxChangedFiles) {
    return { ok: false, reason: 'too-large' };
  }
  return { ok: true };
}
