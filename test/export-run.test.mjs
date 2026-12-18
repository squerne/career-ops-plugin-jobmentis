import { strict as assert } from 'node:assert';
import { test } from './_harness.mjs';
import { makeCtx, makeServer, signedIn } from './_fake.mjs';
import hooks from '../index.mjs';

const row = (num, company, role, status, extra = {}) => ({ num: String(num), date: '2026-11-01', company, role, score: '4/5', status, pdf: '', report: '', notes: 'do not send me', url: '', ...extra });
const snapshotOf = (rows) => Object.freeze({ applications: Object.freeze(rows), pipeline: Object.freeze([]) });
const writes = (server) => server.toolCalls.filter((c) => c.name === 'add_jobs_to_tracker' || c.name === 'update_job_applications');
const codeIn = (out) => /JOBMENTIS_CONFIRM=([0-9a-f]{8})/.exec(out)?.[1];

await test('dry run is the default: the first run only previews and sends nothing', async () => {
  const server = makeServer();
  const { ctx, output } = makeCtx(server);
  signedIn(server, ctx.dataRoot);
  const res = await hooks.export(snapshotOf([row(1, 'Acme', 'PM', 'Applied')]), ctx);
  assert.equal(res.pushed, 0);
  assert.equal(res.preview, true);
  assert.deepEqual(server.toolCalls.map((c) => c.name), ['my_job_applications']);
  assert.deepEqual(server.toolCalls[0].args, { include_closed: true });
  assert.equal(server.toolCalls[0].version, '2025-11-25', 'tools/call carries the negotiated protocol version');
  assert.ok(codeIn(output()));
});

await test('the preview code sends exactly that preview; a stale or wrong code sends nothing', async () => {
  const server = makeServer();
  server.addJob({ title: 'Data Lead', company: 'Beta', status: 'Applied' });
  const rows = [row(1, 'Acme', 'PM', 'Applied', { url: 'https://acme.example/jobs/1' }), row(2, 'Beta', 'Data Lead', 'Interview')];
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const code = codeIn(first.output());

  const wrong = makeCtx(server, { env: { JOBMENTIS_CONFIRM: '00000000' }, dataRoot: first.ctx.dataRoot });
  assert.equal((await hooks.export(snapshotOf(rows), wrong.ctx)).pushed, 0);
  assert.ok(wrong.output().includes('does not match this preview'));

  const dry = makeCtx(server, { env: { JOBMENTIS_CONFIRM: code }, dataRoot: first.ctx.dataRoot, dryRun: true });
  assert.equal((await hooks.export(snapshotOf(rows), dry.ctx)).pushed, 0, '--dry-run never sends, even with the code');
  assert.equal(writes(server).length, 0);

  const ok = makeCtx(server, { env: { JOBMENTIS_CONFIRM: code }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), ok.ctx);
  assert.equal(res.added, 1);
  assert.equal(res.moved, 1);
  assert.equal(res.pushed, 2);
  const [update, add] = writes(server);
  assert.deepEqual(update.args, { changes: [{ job_id: 'job1', status: 'Interviewing' }] });
  assert.deepEqual(add.args, { jobs: [{ title: 'PM', company: 'Acme', status: 'Applied', url: 'https://acme.example/jobs/1', date_applied: '2026-11-01' }] });
  assert.ok(!JSON.stringify(server.toolCalls).includes('do not send me'));

  const again = makeCtx(server, { env: { JOBMENTIS_CONFIRM: code }, dataRoot: first.ctx.dataRoot });
  const res2 = await hooks.export(snapshotOf(rows), again.ctx);
  assert.equal(res2.pushed, 0);
  assert.ok(again.output().includes('Nothing to send'), 'a second run finds JobMentis in step');
});

await test('batching: 60 new jobs go in calls of 25, 25 and 10; 230 changes in calls of 100, 100 and 30', async () => {
  const server = makeServer();
  server.listLimit = 1000;
  const rows = [];
  for (let i = 1; i <= 230; i++) {
    server.addJob({ title: `Role ${i}`, company: 'Old Co', status: 'Applied' });
    rows.push(row(i, 'Old Co', `Role ${i}`, 'Interview'));
  }
  for (let i = 1; i <= 60; i++) rows.push(row(1000 + i, 'New Co', `Role ${i}`, 'Applied'));
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), run.ctx);
  const sizes = writes(server).map((c) => [c.name, (c.args.jobs || c.args.changes).length]);
  assert.deepEqual(sizes, [
    ['update_job_applications', 100], ['update_job_applications', 100], ['update_job_applications', 30],
    ['add_jobs_to_tracker', 25], ['add_jobs_to_tracker', 25], ['add_jobs_to_tracker', 10],
  ]);
  assert.equal(res.moved, 230);
  assert.equal(res.added, 60);
});

await test('a daily cap: sends what still fits, reports how many went through, and stops', async () => {
  const server = makeServer();
  server.actionsLeft = 1; // room for 10 items today
  const rows = [];
  for (let i = 1; i <= 40; i++) rows.push(row(i, 'Co', `Role ${i}`, 'Applied'));
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), run.ctx);
  assert.deepEqual(writes(server).map((c) => c.args.jobs.length), [25, 10], 'the refused batch is resent with the 10 that fit, then nothing more');
  assert.equal(res.added, 10);
  assert.equal(res.left, 30);
  assert.ok(run.output().includes('10 added'));
  assert.ok(run.output().includes('Stopped with 30 left'));
  assert.ok(run.output().includes('Send at most 10 items'));
});

await test('a cap already reached: nothing is sent and the reason is shown', async () => {
  const server = makeServer();
  server.actionsLeft = 0;
  const rows = [row(1, 'Co', 'Role', 'Applied')];
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), run.ctx);
  assert.equal(res.pushed, 0);
  assert.equal(res.left, 1);
  assert.ok(run.output().includes("used today's 50 JobMentis actions"));
});

await test('a job JobMentis tracks beyond the jobs it listed is not added twice, and its move is reported, not sent', async () => {
  const server = makeServer();
  server.listLimit = 0; // JobMentis lists none of them (as when it truncates at 50)
  server.addJob({ title: 'PM', company: 'Acme', status: 'Applied' });
  const rows = [row(1, 'Acme', 'PM', 'Offer')];
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  assert.ok(first.output().includes('not all of them'));
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), run.ctx);
  assert.equal(res.added, 0);
  assert.equal(res.alreadyTracked, 1);
  assert.equal(res.moved, 0);
  assert.equal(server.jobs.length, 1);
  assert.equal(server.jobs[0].status, 'Applied', 'a move the preview did not show is never sent');
  assert.ok(!server.toolCalls.some((c) => c.name === 'update_job_applications'));
  assert.ok(run.output().includes('NOT changed'));
  assert.ok(run.output().includes('#1 Acme | PM | Applied -> Offer_Received'));
});

await test('the preview shows every write: 41 adds and 41 moves are all listed', async () => {
  const server = makeServer();
  server.listLimit = 1000;
  const rows = [];
  for (let i = 1; i <= 41; i++) {
    server.addJob({ title: `Old ${i}`, company: 'Old Co', status: 'Applied' });
    rows.push(row(i, 'Old Co', `Old ${i}`, 'Interview'));
    rows.push(row(100 + i, 'New Co', `New ${i}`, 'Applied'));
  }
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const out = first.output();
  assert.ok(out.includes('#141 New Co | New 41'), 'the 41st add is shown');
  assert.ok(out.includes('#41 Old Co | Old 41'), 'the 41st move is shown');
  assert.ok(!/\.\.\. and \d+ more/.test(out));
});

await test('a sign-in that ends mid-send still reports the batches already written', async () => {
  const server = makeServer();
  let calls = 0;
  server.tools.add_jobs_to_tracker = (args) => {
    calls++;
    if (calls > 1) return { error: 'unreachable', code: 'x' };
    const jobs = args.jobs.map((j, i) => ({ row: i + 1, id: server.addJob({ title: j.title, company: j.company, status: j.status }).id, added: true }));
    server.access.clear(); // the next call is refused, and the refresh fails
    server.refreshFails = true;
    return { text: `${jobs.length} added.`, data: { jobs } };
  };
  const rows = [];
  for (let i = 1; i <= 30; i++) rows.push(row(i, 'Co', `Role ${i}`, 'Applied'));
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot);
  await hooks.export(snapshotOf(rows), first.ctx);
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  const res = await hooks.export(snapshotOf(rows), run.ctx);
  assert.equal(res.added, 25);
  assert.equal(res.pushed, 25, 'the first batch is not reported as nothing');
  assert.equal(res.left, 5);
  assert.ok(run.output().includes('25 added'));
  assert.ok(run.output().includes('sign-in ended'));
  assert.ok(run.output().includes('sign in once'), 'a new sign-in link is still printed');
});

await test('a read-only connection previews but never sends', async () => {
  const server = makeServer();
  const rows = [row(1, 'Acme', 'PM', 'Applied')];
  const first = makeCtx(server);
  signedIn(server, first.ctx.dataRoot, { scope: 'jobmentis.read' });
  await hooks.export(snapshotOf(rows), first.ctx);
  assert.ok(first.output().includes('read only'));
  const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
  assert.equal((await hooks.export(snapshotOf(rows), run.ctx)).pushed, 0);
  assert.equal(writes(server).length, 0);
});

await test('every page of the JobMentis tracker is read before planning, so no tracked job is added again', async () => {
  const server = makeServer();
  for (let i = 1; i <= 120; i++) server.addJob({ title: `Role ${i}`, company: `Co ${i}`, status: 'Applied' });
  const rows = [row(1, 'Co 7', 'Role 7', 'Applied'), row(2, 'Co 119', 'Role 119', 'Interview'), row(3, 'New Co', 'New Role', 'Applied')];
  const { ctx, output } = makeCtx(server);
  signedIn(server, ctx.dataRoot);
  await hooks.export(snapshotOf(rows), ctx);
  const lists = server.toolCalls.filter((c) => c.name === 'my_job_applications');
  assert.deepEqual(lists.map((c) => c.args.next_page ?? null), [null, '50', '100']);
  assert.ok(output().includes('To add: 1. To move: 1. Already in step: 1.'), output());
  assert.ok(!output().includes('not all of them'));
});

await test('the data is read from structuredContent, and from the text when a server sends none', async () => {
  for (const structured of [true, false]) {
    const server = makeServer();
    server.structured = structured;
    server.addJob({ title: 'PM', company: 'Acme', status: 'Applied' });
    const rows = [row(1, 'Acme', 'PM', 'Interview')];
    const first = makeCtx(server);
    signedIn(server, first.ctx.dataRoot);
    await hooks.export(snapshotOf(rows), first.ctx);
    assert.ok(first.output().includes('To add: 0. To move: 1.'), `structured=${structured}: ${first.output()}`);
    const run = makeCtx(server, { env: { JOBMENTIS_CONFIRM: codeIn(first.output()) }, dataRoot: first.ctx.dataRoot });
    const res = await hooks.export(snapshotOf(rows), run.ctx);
    assert.equal(res.moved, 1, `structured=${structured}`);
    assert.equal(server.jobs[0].status, 'Interviewing');
  }
});
