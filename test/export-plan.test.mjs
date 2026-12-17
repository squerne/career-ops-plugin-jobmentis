import { strict as assert } from 'node:assert';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from './_harness.mjs';
import { tempRoot } from './_fake.mjs';
import { addStatusesFrom, buildPlan, makeUrlKey, planCode, previewLines, readAppliedDates } from '../_export.mjs';

const urlKey = makeUrlKey({});
const opts = (extra = {}) => ({ urlKey, addStatuses: addStatusesFrom(undefined), today: '2026-12-05', ...extra });
const row = (num, company, role, status, extra = {}) => ({ num: String(num), date: '2026-11-01', company, role, score: '4.1/5', status, pdf: 'yes', report: '[1](reports/001.md)', notes: 'private note', url: '', ...extra });

await test('a new row is added with only title, employer, link, location, status and date applied', () => {
  const plan = buildPlan([row(1, 'Acme Inc.', 'Senior PM', 'Applied', { url: 'https://boards.greenhouse.io/acme/jobs/1', location: 'Remote' })], { jobs: [] }, opts());
  assert.equal(plan.adds.length, 1);
  assert.deepEqual(plan.adds[0].item, {
    title: 'Senior PM', company: 'Acme Inc.', status: 'Applied', url: 'https://boards.greenhouse.io/acme/jobs/1', location: 'Remote', date_applied: '2026-11-01',
  });
  const sent = JSON.stringify(plan.adds[0].item);
  for (const secret of ['private note', '4.1/5', 'reports/001.md']) assert.ok(!sent.includes(secret), secret);
});

await test('dedupe: a job JobMentis tracks is matched by link first, else by employer and title', () => {
  const jobs = [
    { id: 'a', title: 'Data Lead', employer: 'Beta GmbH', status: 'Applied', postingUrl: 'https://jobs.lever.co/beta/123?utm_source=x' },
    { id: 'b', title: 'Product Designer', employer: 'Café Ltd', status: 'Bookmarked', postingUrl: null },
    { id: 'c', title: 'Engineer', employer: 'Hidden Co', agency: 'Recruit Partners', status: 'Applied', postingUrl: null },
  ];
  const plan = buildPlan([
    row(1, 'Other name', 'Other title', 'Interview', { url: 'https://jobs.lever.co/beta/123/' }),
    row(2, 'Cafe', 'Product  Designer', 'Applied'),
    row(3, 'Recruit Partners', 'Engineer', 'Applied'),
    row(4, 'New Co', 'Analyst', 'Evaluated'),
  ], { jobs }, opts());
  assert.deepEqual(plan.moves.map((m) => [m.row.num, m.item.job_id, m.item.status]), [['1', 'a', 'Interviewing'], ['2', 'b', 'Applied']]);
  assert.equal(plan.moves[1].item.date_applied, '2026-11-01', 'first move past Applied carries the date');
  assert.equal(plan.moves[0].item.date_applied, undefined, 'a job already applied keeps its JobMentis date');
  assert.deepEqual(plan.inStep.map((s) => [s.row.num, s.why]), [['3', 'same']]);
  assert.deepEqual(plan.adds.map((a) => a.item.title), ['Analyst']);
  assert.equal(plan.adds[0].item.status, 'Bookmarked');
  assert.equal(plan.adds[0].item.date_applied, undefined, 'an evaluated job has not been applied to');
});

await test('never moves a job back, never reopens a closed one', () => {
  const jobs = [
    { id: 'a', title: 'A', employer: 'X', status: 'Interviewing' },
    { id: 'b', title: 'B', employer: 'X', status: 'Rejected' },
    { id: 'c', title: 'C', employer: 'X', status: 'Applied' },
  ];
  const plan = buildPlan([row(1, 'X', 'A', 'Applied'), row(2, 'X', 'B', 'Interview'), row(3, 'X', 'C', 'Discarded')], { jobs }, opts());
  assert.deepEqual(plan.inStep.map((s) => s.why), ['jobmentis_further', 'closed_in_jobmentis']);
  assert.deepEqual(plan.moves.map((m) => m.item), [{ job_id: 'c', status: 'Archived' }]);
});

await test('rows that are not sent say why: SKIP, Discarded, unknown status, missing fields, settings', () => {
  const plan = buildPlan([
    row(1, 'A', 'R', 'SKIP'),
    row(2, 'B', 'R', 'Discarded'),
    row(3, 'C', 'R', 'Pending call'),
    row(4, '', 'R', 'Applied'),
    row(5, 'E', 'R', 'Evaluated'),
  ], { jobs: [] }, opts({ addStatuses: addStatusesFrom(['Applied', 'interview', 'nonsense']) }));
  assert.equal(plan.adds.length, 0);
  const why = Object.fromEntries(plan.notSent.map((n) => [n.num, n.reason]));
  assert.ok(why['1'].includes('SKIP rows are never sent'));
  assert.ok(why['2'].includes('Discarded rows are not added'));
  assert.ok(why['3'].includes('"Pending call" is not a career-ops status'));
  assert.ok(why['4'].includes('no company or role'));
  assert.ok(why['5'].includes('Evaluated rows are not added (settings.statuses)'));
});

await test('the same job twice in the tracker is sent once, from its last row', () => {
  const plan = buildPlan([
    row(1, 'Acme', 'PM', 'Applied', { url: 'https://acme.example/jobs/1' }),
    row(2, 'Acme', 'PM', 'Interview', { url: 'https://acme.example/jobs/1?utm_campaign=x' }),
    row(3, 'ACME, Inc.', 'pm', 'Rejected'),
  ], { jobs: [] }, opts());
  assert.deepEqual(plan.adds.map((a) => [a.row.num, a.item.status]), [['3', 'Rejected']]);
  assert.equal(plan.notSent.length, 2);
});

await test('date applied comes from the status ledger, else the row date, and never from the future', () => {
  const root = tempRoot();
  mkdirSync(path.join(root, 'data'), { recursive: true });
  writeFileSync(path.join(root, 'data', 'status-log.tsv'), [
    '7\t2026-10-20\tEvaluated\tApplied\tset-status\t',
    '7\t2026-10-28\tApplied\tInterview\tset-status\t',
    '8\t2026-10-02\t-\tEvaluated\tadd-entry\t',
  ].join('\n'));
  const dates = readAppliedDates(root);
  assert.equal(dates.get(7), '2026-10-20');
  assert.equal(dates.has(8), false);
  const plan = buildPlan([
    row(7, 'A', 'R', 'Interview', { date: '2026-11-15' }),
    row(9, 'B', 'R', 'Applied', { date: '2026-11-03' }),
    row(10, 'C', 'R', 'Applied', { date: '2027-01-01' }),
    row(11, 'D', 'R', 'Applied', { date: '2026-02-30', url: 'https://' }),
  ], { jobs: [] }, opts({ appliedDates: dates }));
  assert.deepEqual(plan.adds.map((a) => a.item.date_applied), ['2026-10-20', '2026-11-03', undefined, undefined]);
  assert.equal(plan.adds[3].item.url, undefined, 'a malformed link is left out rather than sent');
});

await test('the preview code is stable for the same plan and changes when the plan does', () => {
  const rows = [row(1, 'Acme', 'PM', 'Applied')];
  const a = planCode(buildPlan(rows, { jobs: [] }, opts()));
  const b = planCode(buildPlan(rows, { jobs: [] }, opts()));
  const c = planCode(buildPlan([row(1, 'Acme', 'PM', 'Interview')], { jobs: [] }, opts()));
  assert.match(a, /^[0-9a-f]{8}$/);
  assert.equal(a, b);
  assert.notEqual(a, c);
});

await test('the preview lists each write, says what is sent and how to confirm', () => {
  const plan = buildPlan([row(1, 'Acme', 'PM', 'Applied', { url: 'https://acme.example/jobs/1' })], { jobs: [], truncated: true }, opts());
  const text = previewLines(plan, { code: 'abcd1234' }).join('\n');
  assert.ok(text.includes('nothing has been sent'));
  assert.ok(text.includes('#1 Acme | PM | Applied, applied 2026-11-01 | https://acme.example/jobs/1'));
  assert.ok(text.includes('Never sent: notes, scores, reports, CVs, cover letters, PDFs.'));
  assert.ok(text.includes('JOBMENTIS_CONFIRM=abcd1234 node plugins.mjs run jobmentis export'));
  assert.ok(text.includes('not all of them'));
  assert.ok(!text.includes('\u2014'), 'no em dash');
});
