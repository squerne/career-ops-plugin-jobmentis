import { strict as assert } from 'node:assert';
import { test } from './_harness.mjs';
import { makeCtx, makeServer, signedIn } from './_fake.mjs';
import hooks from '../index.mjs';

const match = (i, extra = {}) => ({ match_id: `m${i}`, title: `Role ${i}`, company: `Co ${i}`, location: 'Milan', postingUrl: `https://jobs.example/${i}`, score: 70, isNew: i % 2 === 0, ...extra });

await test('job matches come back as Job[] { title, url, company, location }', async () => {
  const server = makeServer();
  server.matches = [match(1), match(2, { postingUrl: null }), match(3, { location: null })];
  const { ctx, output } = makeCtx(server);
  signedIn(server, ctx.dataRoot);
  const jobs = await hooks.ingest(ctx);
  assert.deepEqual(jobs, [
    { title: 'Role 1', url: 'https://jobs.example/1', company: 'Co 1', location: 'Milan' },
    { title: 'Role 3', url: 'https://jobs.example/3', company: 'Co 3', location: '' },
  ]);
  assert.ok(output().includes('2 job matches with a posting link read'));
});

await test('pages are followed with next_page, up to the page limit', async () => {
  const server = makeServer();
  server.matches = Array.from({ length: 130 }, (_, i) => match(i + 1));
  const { ctx } = makeCtx(server, { settings: { maxPages: 3 } });
  signedIn(server, ctx.dataRoot);
  const jobs = await hooks.ingest(ctx);
  assert.equal(jobs.length, 60);
  assert.deepEqual(server.toolCalls.map((c) => c.args), [{}, { next_page: '20' }, { next_page: '40' }]);
});

await test('settings.newOnly asks JobMentis for the matches not yet seen', async () => {
  const server = makeServer();
  server.matches = [match(1), match(2), match(4)];
  const { ctx } = makeCtx(server, { settings: { newOnly: true } });
  signedIn(server, ctx.dataRoot);
  const jobs = await hooks.ingest(ctx);
  assert.deepEqual(server.toolCalls[0].args, { new_only: true });
  assert.deepEqual(jobs.map((j) => j.title), ['Role 2', 'Role 4']);
});

await test('an account without job matches gets an empty list and the reason, not a failure', async () => {
  const server = makeServer();
  server.matches = null;
  const { ctx, output } = makeCtx(server);
  signedIn(server, ctx.dataRoot);
  const jobs = await hooks.ingest(ctx);
  assert.deepEqual(jobs, []);
  assert.ok(output().includes('JobMentis did not share job matches: The Job Search Agent is not on for this account'));
});
