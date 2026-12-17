import { strict as assert } from 'node:assert';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from './_harness.mjs';
import { makeCtx, makeServer, printedLink, signedIn, tempRoot } from './_fake.mjs';
import { parseSignInReply, pkcePair, resolveOrigin } from '../_auth.mjs';
import hooks from '../index.mjs';

const authFile = (root) => path.join(root, 'data', 'jobmentis-auth.json');
const readAuth = (root) => JSON.parse(readFileSync(authFile(root), 'utf8'));

await test('first run: registers career-ops once, prints a PKCE sign-in link, sends nothing else', async () => {
  const server = makeServer();
  const { ctx, output } = makeCtx(server);
  const jobs = await hooks.ingest(ctx);
  assert.deepEqual(jobs, []);
  assert.equal(server.registrations.length, 1);
  assert.equal(server.registrations[0].client_name, 'career-ops');
  assert.deepEqual(server.registrations[0].redirect_uris, ['http://127.0.0.1/callback']);
  assert.equal(server.registrations[0].token_endpoint_auth_method, 'none');
  const link = new URL(printedLink(output()));
  assert.equal(link.searchParams.get('response_type'), 'code');
  assert.equal(link.searchParams.get('client_id'), 'jmc_1');
  assert.equal(link.searchParams.get('code_challenge_method'), 'S256');
  assert.match(link.searchParams.get('code_challenge') || '', /^[A-Za-z0-9_-]{43}$/);
  assert.match(link.searchParams.get('redirect_uri') || '', /^http:\/\/127\.0\.0\.1:\d{5}\/callback$/);
  assert.equal(link.searchParams.get('scope'), 'jobmentis.read jobmentis.write');
  assert.equal(link.searchParams.get('resource'), 'https://www.jobmentis.com/api/mcp');
  assert.ok(output().includes("JOBMENTIS_SIGNIN='<the address>' node plugins.mjs run jobmentis ingest"));
  assert.equal(server.toolCalls.length, 0);
  if (process.platform !== 'win32') assert.equal(statSync(authFile(ctx.dataRoot)).mode & 0o777, 0o600);

  // A second run without the answer prints a new link but does not register again.
  await hooks.ingest(makeCtx(server, { dataRoot: ctx.dataRoot }).ctx);
  assert.equal(server.registrations.length, 1);
});

await test('sign-in: the pasted address is checked against the link, exchanged with the verifier, then stored', async () => {
  const server = makeServer();
  server.matches = [{ match_id: 'm1', title: 'PM', company: 'Acme', location: 'Remote', postingUrl: 'https://acme.example/jobs/1' }];
  const first = makeCtx(server);
  await hooks.ingest(first.ctx);
  const landed = server.approve(printedLink(first.output()));

  // An address from another sign-in (another state) is refused and a new link printed.
  const forged = new URL(landed);
  forged.searchParams.set('state', 'not-the-state');
  const bad = makeCtx(server, { env: { JOBMENTIS_SIGNIN: forged.toString() }, dataRoot: first.ctx.dataRoot });
  assert.deepEqual(await hooks.ingest(bad.ctx), []);
  assert.ok(bad.output().includes('belongs to another sign-in link'));

  // The refused run printed a fresh link: approving that one works.
  const landed2 = server.approve(printedLink(bad.output()));
  const good = makeCtx(server, { env: { JOBMENTIS_SIGNIN: landed2 }, dataRoot: first.ctx.dataRoot });
  const jobs = await hooks.ingest(good.ctx);
  assert.ok(good.output().includes('signed in'));
  assert.deepEqual(jobs, [{ title: 'PM', url: 'https://acme.example/jobs/1', company: 'Acme', location: 'Remote' }]);
  const saved = readAuth(first.ctx.dataRoot);
  assert.equal(saved.clientId, 'jmc_1');
  assert.ok(saved.refreshToken && saved.accessToken);
  assert.equal(saved.pending, undefined);
  assert.ok(!readFileSync(authFile(first.ctx.dataRoot), 'utf8').includes('code-'), 'the code is never stored');
});

await test('a declined or expired sign-in says so and offers a new link', async () => {
  const server = makeServer();
  const first = makeCtx(server);
  await hooks.ingest(first.ctx);
  const link = new URL(printedLink(first.output()));
  const declined = `${link.searchParams.get('redirect_uri')}?error=access_denied&state=${link.searchParams.get('state')}`;
  const run = makeCtx(server, { env: { JOBMENTIS_SIGNIN: declined }, dataRoot: first.ctx.dataRoot });
  await hooks.ingest(run.ctx);
  assert.ok(run.output().includes('access_denied'));
  assert.ok(printedLink(run.output()), 'a new link is printed');

  const unknownCode = makeCtx(server, { env: { JOBMENTIS_SIGNIN: 'code-999' }, dataRoot: first.ctx.dataRoot });
  await hooks.ingest(unknownCode.ctx);
  assert.ok(unknownCode.output().includes('did not accept the code (invalid_grant)'));
});

await test('an expired access token is refreshed, and the rotated refresh token is kept', async () => {
  const server = makeServer();
  const { ctx } = makeCtx(server);
  const before = signedIn(server, ctx.dataRoot, { expired: true });
  await hooks.ingest(ctx);
  const after = readAuth(ctx.dataRoot);
  assert.notEqual(after.refreshToken, before.refresh);
  assert.ok(!server.refresh.has(before.refresh), 'the old refresh token no longer works');
  assert.ok(after.accessTokenExpiresAt > Date.now());
  assert.equal(server.requests.filter((r) => r.path === '/api/mcp/oauth/token').length, 1);
});

await test('a 401 from JobMentis refreshes once and retries the same call', async () => {
  const server = makeServer();
  const { ctx } = makeCtx(server);
  signedIn(server, ctx.dataRoot);
  server.next401 = 1;
  await hooks.ingest(ctx);
  assert.equal(server.requests.filter((r) => r.path === '/api/mcp/oauth/token').length, 1);
  assert.deepEqual(server.toolCalls.map((c) => c.name), ['my_job_matches']);
});

await test('a sign-in that has ended (refresh refused) drops the tokens and prints a new link', async () => {
  const server = makeServer();
  const { ctx, output } = makeCtx(server);
  signedIn(server, ctx.dataRoot, { expired: true });
  server.refreshFails = true;
  assert.deepEqual(await hooks.ingest(ctx), []);
  assert.ok(output().includes('sign-in has ended'));
  assert.ok(printedLink(output()));
  const after = readAuth(ctx.dataRoot);
  assert.equal(after.refreshToken, undefined);
  assert.equal(after.clientId, 'jmc_1', 'the app registration is kept');
  assert.equal(server.registrations.length, 0);
});

await test('sign out revokes the refresh token (RFC 7009) and deletes the local file', async () => {
  const server = makeServer();
  const { ctx, output } = makeCtx(server, { env: { JOBMENTIS_SIGNOUT: '1' } });
  const t = signedIn(server, ctx.dataRoot);
  assert.deepEqual(await hooks.ingest(ctx), []);
  assert.deepEqual(server.revoked, [t.refresh]);
  const revoke = server.requests.find((r) => r.path === '/api/mcp/oauth/revoke');
  assert.equal(new URLSearchParams(revoke.body).get('token_type_hint'), 'refresh_token');
  assert.equal(existsSync(authFile(ctx.dataRoot)), false);
  assert.ok(output().includes('signed out'));
  assert.equal(server.toolCalls.length, 0);
});

await test('helpers: origin, PKCE pair, and every form of a pasted answer', () => {
  assert.equal(resolveOrigin({}), 'https://www.jobmentis.com');
  assert.equal(resolveOrigin({ JOBMENTIS_URL: 'http://localhost:3000/' }), 'http://localhost:3000');
  assert.throws(() => resolveOrigin({ JOBMENTIS_URL: 'http://example.com' }), /https/);
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(parseSignInReply('http://127.0.0.1:50000/callback?code=abc&state=xyz'), { code: 'abc', state: 'xyz', error: null, errorDescription: null, hadState: true });
  assert.equal(parseSignInReply("'http://127.0.0.1:50000/callback?code=abc&state=xyz'").code, 'abc');
  assert.equal(parseSignInReply('code=abc&state=xyz').state, 'xyz');
  assert.deepEqual(parseSignInReply('abc'), { code: 'abc', state: null, error: null, errorDescription: null, hadState: false });
});

await test('a sign-in file for another origin is not used', async () => {
  const server = makeServer();
  const root = tempRoot();
  const { file } = signedIn(server, root);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...data, origin: 'https://elsewhere.example' }));
  const { ctx, output } = makeCtx(server, { dataRoot: root });
  await hooks.ingest(ctx);
  assert.ok(printedLink(output()));
  assert.equal(server.toolCalls.length, 0);
});

await test('the loopback redirect: registered without a port, asked for on a random port, as JobMentis matches it', async () => {
  const server = makeServer();
  const { ctx, output } = makeCtx(server);
  await hooks.ingest(ctx);
  const reg = server.registrations[0];
  assert.deepEqual(reg.redirect_uris, ['http://127.0.0.1/callback']);
  assert.equal(reg.token_endpoint_auth_method, 'none');
  const asked = new URL(new URL(printedLink(output())).searchParams.get('redirect_uri') || '');
  // JobMentis (oauthRules.redirectUriMatches, RFC 8252 7.3): an http loopback URI matches a
  // registered one with the same host, path and query, whatever the port.
  const registered = new URL(reg.redirect_uris[0]);
  assert.equal(asked.protocol, 'http:');
  assert.equal(asked.hostname, registered.hostname);
  assert.equal(asked.pathname, registered.pathname);
  assert.equal(asked.search, registered.search);
  assert.ok(Number(asked.port) >= 49152 && Number(asked.port) <= 65535, `port ${asked.port}`);
});
