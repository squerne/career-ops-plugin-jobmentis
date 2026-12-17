// A fake JobMentis for the tests: the OAuth endpoints, the MCP endpoint and the four tools the
// plugin uses, answering the way the real server does. Its `fetch` behaves like career-ops'
// guarded ctx.fetch: an answer that is not 2xx is thrown as an error carrying `status` and the
// message "HTTP <status>: <body>".

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ORIGIN = 'https://www.jobmentis.com';

/** @param {string} v */
const s256 = (v) => createHash('sha256').update(v).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const keyOf = (j) => `${String(j.title).toLowerCase()}|${String(j.company || j.employer || '').toLowerCase()}`;

export function makeServer() {
  const s = {
    requests: /** @type {any[]} */ ([]),
    toolCalls: /** @type {Array<{ name: string, args: any, version: string | null }>} */ ([]),
    registrations: /** @type {any[]} */ ([]),
    codes: new Map(),
    access: new Set(),
    refresh: new Set(),
    revoked: /** @type {string[]} */ ([]),
    scope: 'jobmentis.read jobmentis.write',
    tokenCounter: 0,
    next401: 0,
    refreshFails: false,
    /** JobMentis's tracker. */
    jobs: /** @type {any[]} */ ([]),
    listLimit: 50,
    /** Send structuredContent, as JobMentis does; false stands for a server that sends text only. */
    structured: true,
    /** Daily actions left (one per 10 items). */
    actionsLeft: Infinity,
    /** Job matches, or null when the account may not use them. */
    matches: /** @type {any[] | null} */ ([]),
    /** Extra tool handlers by name. */
    tools: /** @type {Record<string, (args: any) => any>} */ ({}),

    mint() {
      s.tokenCounter++;
      const access = `at-${s.tokenCounter}`;
      const refresh = `rt-${s.tokenCounter}`;
      s.access.add(access);
      s.refresh.add(refresh);
      return { access, refresh };
    },

    /** What the authorization page does once the person approves: a code for this challenge. */
    approve(/** @type {string} */ authorizeUrl) {
      const u = new URL(authorizeUrl);
      const code = `code-${s.codes.size + 1}`;
      s.codes.set(code, {
        challenge: u.searchParams.get('code_challenge'),
        redirectUri: u.searchParams.get('redirect_uri'),
        clientId: u.searchParams.get('client_id'),
      });
      const back = new URL(u.searchParams.get('redirect_uri') || '');
      back.searchParams.set('code', code);
      back.searchParams.set('state', u.searchParams.get('state') || '');
      return back.toString();
    },

    addJob(/** @type {any} */ j) {
      const job = { id: `job${s.jobs.length + 1}`, status: 'Bookmarked', ...j };
      s.jobs.push(job);
      return job;
    },

    fetch: /** @type {(url: string, init?: any) => Promise<Response>} */ (async () => { throw new Error('set below'); }),
  };

  const send = (status, body, headers = {}) => {
    const text = body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
    if (status < 200 || status >= 300) {
      const err = /** @type {any} */ (new Error(`HTTP ${status}${text ? `: ${text.slice(0, 300)}` : ''}`));
      err.status = status;
      throw err;
    }
    return new Response(status === 202 || status === 204 ? null : text, { status, headers: { 'content-type': 'application/json', ...headers } });
  };

  // As JobMentis's registerMcpTool answers: the text, and the same answer as structuredContent
  // ({ ok, message, data } or { ok: false, error: { code, message, ...details } }), unless a test
  // turns structuredContent off to stand for an older server.
  /** @param {{ text?: string, data?: any, error?: string, code?: string, details?: object }} r */
  const toolAnswer = (r) => {
    const parts = [r.error, r.text, r.data !== undefined ? JSON.stringify(r.data) : undefined].filter(Boolean);
    const text = parts.join('\n\n') || 'Done.';
    const structuredContent = r.error
      ? { ok: false, error: { code: r.code || 'error', message: r.error, ...(r.details || {}) } }
      : { ok: true, message: r.text ?? null, data: r.data === undefined ? null : r.data };
    return { content: [{ type: 'text', text }], ...(r.error ? { isError: true } : {}), ...(s.structured ? { structuredContent } : {}) };
  };

  const capped = (items) => {
    const cost = Math.max(1, Math.ceil(items / 10));
    if (cost <= s.actionsLeft) { s.actionsLeft -= cost; return null; }
    if (s.actionsLeft > 0) {
      return {
        error: `This call carries ${items} items, which counts as ${cost} JobMentis actions (one per 10), and ${s.actionsLeft} are left today. Send at most ${s.actionsLeft * 10} items in this call, and the rest after 23:00 UTC.`,
        code: 'too_many_items',
        details: { items, actionsNeeded: cost, actionsLeft: s.actionsLeft, maxItems: s.actionsLeft * 10, itemsPerAction: 10 },
      };
    }
    return { error: "You have used today's 50 JobMentis actions. It resets at 23:00 UTC.", code: 'daily_actions_used', details: { limit: 50 } };
  };

  const builtins = {
    my_job_applications(args) {
      const list = s.jobs.filter((j) => args.include_closed || !['Rejected', 'Position_Closed', 'No_Answer', 'Archived'].includes(j.status));
      const from = Number(args.next_page || 0);
      const page = list.slice(from, from + s.listLimit);
      const more = from + s.listLimit < list.length;
      return {
        data: {
          count: list.length,
          returned: page.length,
          jobs: page.map((j) => ({ job_id: j.id, id: j.id, title: j.title, employer: j.company, agency: j.agency || null, status: j.status, location: j.location || null, postingUrl: j.url || null })),
          truncated: more,
          next_page: more ? String(from + s.listLimit) : null,
        },
      };
    },
    add_jobs_to_tracker(args) {
      const cap = capped(args.jobs.length);
      if (cap) return cap;
      const rows = args.jobs.map((j, i) => {
        const found = s.jobs.find((x) => (j.url && x.url === j.url) || keyOf(x) === keyOf(j));
        if (found) return { row: i + 1, id: found.id, title: found.title, status: found.status, alreadyTracked: true };
        const job = s.addJob({ title: j.title, company: j.company, url: j.url, location: j.location, status: j.status || 'Bookmarked', dateApplied: j.date_applied });
        return { row: i + 1, id: job.id, title: job.title, status: job.status, added: true, scoring: 'queued' };
      });
      return { text: `${rows.filter((r) => r.added).length} added to the tracker.`, data: { jobs: rows } };
    },
    update_job_applications(args) {
      const cap = capped(args.changes.length);
      if (cap) return cap;
      const changes = args.changes.map((c) => {
        const job = s.jobs.find((j) => j.id === c.job_id);
        if (!job) return { job_id: c.job_id, error: 'No job with this id.' };
        const from = job.status;
        if (c.status) job.status = c.status;
        if (c.date_applied) job.dateApplied = c.date_applied;
        return { job_id: c.job_id, changed: true, from, status: job.status };
      });
      return { text: `${changes.length} jobs updated.`, data: { changes } };
    },
    my_job_matches(args) {
      if (s.matches === null) return { error: 'The Job Search Agent is not on for this account. It is started in Account > Job search: https://www.jobmentis.com/app/account?section=job-search', code: 'feature_locked' };
      const all = args.new_only ? s.matches.filter((m) => m.isNew) : s.matches;
      const from = Number(args.next_page || 0);
      return {
        data: {
          count: all.length,
          matches: all.slice(from, from + 20),
          next_page: from + 20 < all.length ? String(from + 20) : null,
        },
      };
    },
  };

  s.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method || 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const body = typeof init.body === 'string' ? init.body : '';
    s.requests.push({ method, path: u.pathname, headers, body });
    if (u.protocol !== 'https:' || (u.hostname !== 'www.jobmentis.com' && u.hostname !== 'jobmentis.com')) throw new Error(`plugin egress to "${u.hostname}" is not in allowedHosts`);

    if (method === 'GET' && u.pathname === '/.well-known/oauth-authorization-server') {
      return send(200, {
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/app/connect`,
        token_endpoint: `${ORIGIN}/api/mcp/oauth/token`,
        registration_endpoint: `${ORIGIN}/api/mcp/oauth/register`,
        revocation_endpoint: `${ORIGIN}/api/mcp/oauth/revoke`,
        code_challenge_methods_supported: ['S256'],
      });
    }
    if (method === 'POST' && u.pathname === '/api/mcp/oauth/register') {
      const meta = JSON.parse(body);
      s.registrations.push(meta);
      return send(201, { client_id: `jmc_${s.registrations.length}`, client_name: meta.client_name, redirect_uris: meta.redirect_uris, token_endpoint_auth_method: 'none' });
    }
    if (method === 'POST' && u.pathname === '/api/mcp/oauth/token') {
      const p = new URLSearchParams(body);
      if (p.get('grant_type') === 'authorization_code') {
        const c = s.codes.get(p.get('code'));
        s.codes.delete(p.get('code'));
        if (!c) return send(400, { error: 'invalid_grant', error_description: 'The code is unknown, expired or already used.' });
        if (c.redirectUri !== p.get('redirect_uri') || c.clientId !== p.get('client_id')) return send(400, { error: 'invalid_grant' });
        if (s256(p.get('code_verifier') || '') !== c.challenge) return send(400, { error: 'invalid_grant', error_description: 'The PKCE verifier does not match.' });
        const t = s.mint();
        return send(200, { access_token: t.access, token_type: 'Bearer', expires_in: 3600, refresh_token: t.refresh, scope: s.scope });
      }
      if (p.get('grant_type') === 'refresh_token') {
        const old = p.get('refresh_token') || '';
        if (s.refreshFails || !s.refresh.has(old)) return send(400, { error: 'invalid_grant', error_description: 'The refresh token is unknown, expired or revoked.' });
        s.refresh.delete(old);
        const t = s.mint();
        return send(200, { access_token: t.access, token_type: 'Bearer', expires_in: 3600, refresh_token: t.refresh, scope: s.scope });
      }
      return send(400, { error: 'unsupported_grant_type' });
    }
    if (method === 'POST' && u.pathname === '/api/mcp/oauth/revoke') {
      const token = new URLSearchParams(body).get('token') || '';
      s.revoked.push(token);
      s.refresh.delete(token);
      return send(200, null);
    }
    if (method === 'POST' && u.pathname === '/api/mcp') {
      const bearer = (headers.authorization || '').replace(/^Bearer /, '');
      if (s.next401 > 0) { s.next401--; return send(401, { error: 'invalid_token' }); }
      if (!s.access.has(bearer)) return send(401, { error: 'invalid_token' });
      const msg = JSON.parse(body);
      if (msg.method === 'initialize') {
        return send(200, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'jobmentis', version: 'test' } } });
      }
      if (msg.method === 'notifications/initialized') return send(202, null);
      if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        s.toolCalls.push({ name, args, version: headers['mcp-protocol-version'] || null });
        const handler = s.tools[name] || builtins[name];
        if (!handler) return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: `Tool ${name} not found` } });
        return send(200, { jsonrpc: '2.0', id: msg.id, result: toolAnswer(handler(args)) });
      }
      return send(200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
    }
    return send(404, { error: 'not_found' });
  };

  return s;
}

/**
 * A plugin ctx over the fake server, with the log captured.
 * @param {ReturnType<typeof makeServer>} server
 * @param {{ env?: Record<string, string>, settings?: object, dryRun?: boolean, dataRoot?: string }} [o]
 */
export function makeCtx(server, o = {}) {
  const lines = /** @type {string[]} */ ([]);
  const ctx = {
    env: Object.freeze({ ...(o.env || {}) }),
    settings: Object.freeze({ ...(o.settings || {}) }),
    dryRun: o.dryRun === true,
    dataRoot: o.dataRoot || tempRoot(),
    log: (...a) => lines.push(a.join(' ')),
    fetch: server.fetch,
  };
  return { ctx, lines, output: () => lines.join('\n') };
}

export function tempRoot() {
  return mkdtempSync(path.join(os.tmpdir(), 'jm-plugin-test-'));
}

/**
 * Write a signed-in state, as a finished sign-in leaves it.
 * @param {ReturnType<typeof makeServer>} server @param {string} dataRoot @param {{ expired?: boolean, scope?: string }} [o]
 */
export function signedIn(server, dataRoot, o = {}) {
  const t = server.mint();
  mkdirSync(path.join(dataRoot, 'data'), { recursive: true });
  const file = path.join(dataRoot, 'data', 'jobmentis-auth.json');
  writeFileSync(file, JSON.stringify({
    origin: ORIGIN,
    endpoints: {
      authorization: `${ORIGIN}/app/connect`, token: `${ORIGIN}/api/mcp/oauth/token`,
      registration: `${ORIGIN}/api/mcp/oauth/register`, revocation: `${ORIGIN}/api/mcp/oauth/revoke`,
    },
    clientId: 'jmc_1',
    accessToken: t.access,
    accessTokenExpiresAt: o.expired ? Date.now() - 1000 : Date.now() + 3_600_000,
    refreshToken: t.refresh,
    scope: o.scope || server.scope,
  }), { mode: 0o600 });
  return { file, ...t };
}

/** The URL printed by a sign-in prompt. @param {string} out */
export function printedLink(out) {
  const m = /(https:\/\/www\.jobmentis\.com\/app\/connect\?\S+)/.exec(out);
  return m ? m[1] : '';
}
