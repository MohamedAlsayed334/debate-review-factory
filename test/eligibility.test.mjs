import assert from 'node:assert/strict';
import test from 'node:test';
import { checkEligible } from '../core/eligibility.mjs';

const repoCfg = {
  authors: ['MohamedAlsayed334', 'vps-bot'],
  limits: { maxChangedFiles: 150 },
};

const basePr = {
  isDraft: false,
  isCrossRepository: false,
  author: { login: 'mohamedalsayed334' },
  changedFiles: 12,
};

test('checkEligible handles draft, fork, author, too-large, and ok', () => {
  assert.deepEqual(checkEligible(basePr, repoCfg), { ok: true });
  assert.deepEqual(checkEligible({ ...basePr, changedFiles: 150 }, repoCfg), { ok: true });
  assert.deepEqual(checkEligible({ ...basePr, isDraft: true }, repoCfg), { ok: false, reason: 'draft' });
  assert.deepEqual(checkEligible({ ...basePr, isCrossRepository: true }, repoCfg), { ok: false, reason: 'fork' });
  assert.deepEqual(
    checkEligible({ ...basePr, author: { login: 'stranger' } }, repoCfg),
    { ok: false, reason: 'author-not-allowed' }
  );
  assert.deepEqual(
    checkEligible({ ...basePr, changedFiles: 151 }, repoCfg),
    { ok: false, reason: 'too-large' }
  );
});
