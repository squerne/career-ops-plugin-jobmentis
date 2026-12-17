import { strict as assert } from 'node:assert';
import { test } from './_harness.mjs';
import { CLOSED_STATUSES, DEFAULT_ADD_STATUSES, STATUS_MAP, careerOpsStatus, decideMove } from '../_status.mjs';

const JOBMENTIS_STATUSES = ['Bookmarked', 'Preparing', 'Referral_Pending', 'Applied', 'Interviewing', 'Negotiating', 'Offer_Received', 'Offer_Accepted', 'Rejected', 'Position_Closed', 'No_Answer', 'Archived'];

await test('every career-ops state maps to a JobMentis status, or to nothing for SKIP', () => {
  assert.deepEqual(STATUS_MAP, {
    Evaluated: 'Bookmarked',
    Speculative: 'Applied',
    Applied: 'Applied',
    Responded: 'Applied',
    Assessment: 'Interviewing',
    Interview: 'Interviewing',
    Offer: 'Offer_Received',
    Hired: 'Offer_Accepted',
    Rejected: 'Rejected',
    Discarded: 'Archived',
    SKIP: null,
  });
  for (const v of Object.values(STATUS_MAP)) if (v !== null) assert.ok(JOBMENTIS_STATUSES.includes(v), v);
  for (const s of DEFAULT_ADD_STATUSES) assert.ok(STATUS_MAP[s], s);
  assert.ok(!DEFAULT_ADD_STATUSES.includes('Discarded'));
  assert.ok(!DEFAULT_ADD_STATUSES.includes('SKIP'));
});

await test('tracker cells read as their canonical state, aliases, bold and dates included', () => {
  assert.equal(careerOpsStatus('Applied'), 'Applied');
  assert.equal(careerOpsStatus('applied'), 'Applied');
  assert.equal(careerOpsStatus('**Interview** 2026-02-10'), 'Interview');
  assert.equal(careerOpsStatus('Applied 2026-01-02 via referral'), 'Applied');
  assert.equal(careerOpsStatus('Aplicado'), 'Applied');
  assert.equal(careerOpsStatus('Mülakat'), 'Interview');
  assert.equal(careerOpsStatus('Rechazado'), 'Rejected');
  assert.equal(careerOpsStatus('online assessment'), 'Assessment');
  assert.equal(careerOpsStatus('Online_Assessment'), 'Assessment');
  assert.equal(careerOpsStatus('geo blocker'), 'SKIP');
  assert.equal(careerOpsStatus('Accepted'), 'Hired');
  assert.equal(careerOpsStatus('DUPLICADO de #12'), 'Discarded');
  assert.equal(careerOpsStatus('Maybe later'), null);
  assert.equal(careerOpsStatus(''), null);
  assert.equal(careerOpsStatus(undefined), null);
});

await test('a tracked job moves forward or closes, never back, and is never reopened', () => {
  assert.deepEqual(decideMove('Applied', 'Interviewing'), { move: true, why: 'forward' });
  assert.deepEqual(decideMove(undefined, 'Applied'), { move: true, why: 'forward' });
  assert.deepEqual(decideMove('Interviewing', 'Applied'), { move: false, why: 'jobmentis_further' });
  assert.deepEqual(decideMove('Applied', 'Applied'), { move: false, why: 'same' });
  assert.deepEqual(decideMove('Negotiating', 'Offer_Received'), { move: false, why: 'jobmentis_further' });
  assert.deepEqual(decideMove('Interviewing', 'Rejected'), { move: true, why: 'closed' });
  assert.deepEqual(decideMove('Applied', 'Archived'), { move: true, why: 'closed' });
  assert.deepEqual(decideMove('Rejected', 'Applied'), { move: false, why: 'closed_in_jobmentis' });
  assert.deepEqual(decideMove('Archived', 'Rejected'), { move: false, why: 'closed_in_jobmentis' });
  assert.deepEqual(decideMove('No_Answer', 'Rejected'), { move: true, why: 'outcome' });
  for (const s of CLOSED_STATUSES) assert.ok(JOBMENTIS_STATUSES.includes(s));
});
