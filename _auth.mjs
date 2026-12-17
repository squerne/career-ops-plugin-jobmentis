// @ts-check
// Sign-in to JobMentis: OAuth 2.1 authorization code + PKCE (S256), a public client registered
// once by Dynamic Client Registration (RFC 7591), a loopback redirect on 127.0.0.1 (RFC 8252).
//
// What a career-ops plugin may not do shapes this file. A community plugin may not open a
// socket (node:http, node:net) or start a process (the browser), and every hook has a time
// limit (15 seconds for ingest). So nothing listens on the loopback port: the person opens
// the link, approves, and copies the address their browser lands on (the page does not load,
// which is expected). The next run reads that address from JOBMENTIS_SIGNIN, checks the state,
// and exchanges the code with the PKCE verifier kept in the local file. The code works once,
// for 5 minutes, and only with that verifier, so the address is of no use to anyone else.
//
// Stored in <data root>/data/jobmentis-auth.json (mode 600; career-ops keeps data/ out of git):
// the origin, the endpoints, the client id, the refresh token and the current access token.
// Access tokens last 1 hour; refresh tokens 90 days and rotate on every refresh.

import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { formBody, oauthError, requestJson } from './_http.mjs';

export const DEFAULT_ORIGIN = 'https://www.jobmentis.com';
export const CLIENT_NAME = 'career-ops';
export const SCOPE = 'jobmentis.read jobmentis.write';
export const REGISTERED_REDIRECT = 'http://127.0.0.1/callback';
const REFRESH_MARGIN_MS = 60_000;

export class SignInNeeded extends Error {
  /** @param {string} [message] */
  constructor(message = 'Not signed in to JobMentis.') {
    super(message);
    this.name = 'SignInNeeded';
  }
}

/**
 * The JobMentis origin: JOBMENTIS_URL when set (https, or http on a loopback host for a local
 * server), else the public site.
 * @param {Record<string, string | undefined>} [env]
 */
export function resolveOrigin(env) {
  const raw = (env?.JOBMENTIS_URL || '').trim();
  if (!raw) return DEFAULT_ORIGIN;
  let u;
  try { u = new URL(raw); } catch { throw new Error(`JOBMENTIS_URL is not a web address: ${raw}`); }
  const loopback = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) {
    throw new Error('JOBMENTIS_URL must start with https:// (http:// only for localhost).');
  }
  return u.origin;
}

/** @param {string} dataRoot @param {string} origin */
export function authFilePath(dataRoot, origin) {
  const name = origin === DEFAULT_ORIGIN
    ? 'jobmentis-auth.json'
    : `jobmentis-auth-${new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_')}.json`;
  return path.join(dataRoot, 'data', name);
}

/** @param {Buffer} buf */
export function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** RFC 7636: a 43-character verifier and its S256 challenge. */
export function pkcePair(random = randomBytes) {
  const verifier = base64Url(random(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** @param {string} file */
function readState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Write the file whole, readable by its owner only. @param {string} file @param {object} data */
function writeState(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* not supported on this file system */ }
}

/**
 * Read what the person pasted after approving: the whole address, its query, or the code alone.
 * @param {string} pasted
 * @returns {{ code: string, state: string | null, error: string | null, errorDescription: string | null, hadState: boolean }}
 */
export function parseSignInReply(pasted) {
  const s = String(pasted || '').trim().replace(/^["']|["']$/g, '');
  let params;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.startsWith('/')) params = new URL(s, 'http://127.0.0.1').searchParams;
  else if (s.includes('=')) params = new URLSearchParams(s.replace(/^\?/, ''));
  else return { code: s, state: null, error: null, errorDescription: null, hadState: false };
  return {
    code: params.get('code') || '',
    state: params.get('state'),
    error: params.get('error'),
    errorDescription: params.get('error_description'),
    hadState: params.has('state'),
  };
}

/**
 * The sign-in session for one origin, backed by the local file.
 * @param {any} ctx  the plugin ctx: env, dataRoot, fetch
 * @param {{ now?: () => number, random?: (n: number) => Buffer }} [deps]
 */
export function createSession(ctx, deps = {}) {
  const now = deps.now || (() => Date.now());
  const random = deps.random || randomBytes;
  const origin = resolveOrigin(ctx.env);
  const file = authFilePath(ctx.dataRoot || process.cwd(), origin);
  /** @type {any} */
  let state = readState(file);
  if (state.origin && state.origin !== origin) state = {};
  const save = () => writeState(file, { ...state, origin });
  const resource = `${origin}/api/mcp`;

  async function endpoints() {
    if (state.endpoints?.token) return state.endpoints;
    const answer = await requestJson(ctx, `${origin}/.well-known/oauth-authorization-server`, { headers: { Accept: 'application/json' } });
    const m = answer.json;
    if (!answer.ok || !m?.authorization_endpoint || !m?.token_endpoint) {
      throw new Error(`JobMentis sign-in details could not be read from ${origin} (HTTP ${answer.status}).`);
    }
    if (Array.isArray(m.code_challenge_methods_supported) && !m.code_challenge_methods_supported.includes('S256')) {
      throw new Error('JobMentis does not offer PKCE S256 sign-in at this address.');
    }
    state.endpoints = {
      authorization: m.authorization_endpoint,
      token: m.token_endpoint,
      registration: m.registration_endpoint || `${origin}/api/mcp/oauth/register`,
      revocation: m.revocation_endpoint || null,
    };
    return state.endpoints;
  }

  async function clientId() {
    if (state.clientId) return state.clientId;
    const ep = await endpoints();
    const answer = await requestJson(ctx, ep.registration, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [REGISTERED_REDIRECT],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: SCOPE,
      }),
    });
    if (!answer.ok || typeof answer.json?.client_id !== 'string') {
      const why = oauthError(answer);
      throw new Error(`JobMentis did not register career-ops as an app (HTTP ${answer.status}${why ? `, ${why}` : ''}).${answer.status === 429 ? ' Try again in an hour.' : ''}`);
    }
    state.clientId = answer.json.client_id;
    save();
    return state.clientId;
  }

  /** @param {any} json */
  function keepTokens(json) {
    state.accessToken = json.access_token;
    state.accessTokenExpiresAt = now() + Math.max(60, Number(json.expires_in) || 3600) * 1000;
    if (typeof json.refresh_token === 'string' && json.refresh_token) state.refreshToken = json.refresh_token;
    state.scope = typeof json.scope === 'string' ? json.scope : state.scope;
    state.signedInAt = state.signedInAt || new Date(now()).toISOString();
  }

  const isSignedIn = () => typeof state.refreshToken === 'string' && state.refreshToken.length > 0;

  function forgetTokens() {
    delete state.accessToken;
    delete state.accessTokenExpiresAt;
    delete state.refreshToken;
    delete state.scope;
    delete state.signedInAt;
  }

  return {
    origin,
    file,
    get signedIn() { return isSignedIn(); },
    get waitingForSignIn() { return !!state.pending; },
    get canWrite() { return !state.scope || String(state.scope).split(/\s+/).includes('jobmentis.write'); },

    /** Register if needed, keep a fresh PKCE verifier and state, and return the link to open. */
    async startSignIn() {
      const ep = await endpoints();
      const id = await clientId();
      const { verifier, challenge } = pkcePair(random);
      const port = 49152 + (random(2).readUInt16BE(0) % 16383);
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const st = base64Url(random(16));
      state.pending = { verifier, state: st, redirectUri, createdAt: new Date(now()).toISOString() };
      save();
      const url = new URL(ep.authorization);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: id,
        redirect_uri: redirectUri,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: st,
        scope: SCOPE,
        resource,
      }).toString();
      return { url: url.toString(), redirectUri };
    },

    /** Exchange the code from the address the person pasted. Throws with a plain reason. */
    async finishSignIn(/** @type {string} */ pasted) {
      const pending = state.pending;
      if (!pending) throw new Error('No sign-in is waiting for an answer. Run the command once without JOBMENTIS_SIGNIN to get a new link.');
      const reply = parseSignInReply(pasted);
      const drop = () => { delete state.pending; save(); };
      if (reply.error) {
        drop();
        throw new Error(`JobMentis answered "${reply.error}"${reply.errorDescription ? `: ${reply.errorDescription}` : ''}.`);
      }
      if (!reply.code) throw new Error('JOBMENTIS_SIGNIN holds no code. Paste the whole address your browser went to after you approved.');
      if (reply.hadState && reply.state !== pending.state) {
        throw new Error('That address belongs to another sign-in link. Use the address from the last link printed.');
      }
      const ep = await endpoints();
      const answer = await requestJson(ctx, ep.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: formBody({
          grant_type: 'authorization_code',
          code: reply.code,
          redirect_uri: pending.redirectUri,
          client_id: state.clientId,
          code_verifier: pending.verifier,
          resource,
        }),
      });
      if (!answer.ok || typeof answer.json?.access_token !== 'string') {
        drop();
        const why = oauthError(answer);
        throw new Error(`JobMentis did not accept the code (${why || `HTTP ${answer.status}`}). Codes work once and expire 5 minutes after you approve.`);
      }
      delete state.pending;
      forgetTokens();
      keepTokens(answer.json);
      save();
    },

    /** A valid access token, refreshed when it expires within a minute (or when forced). */
    async accessToken({ force = false } = {}) {
      if (!isSignedIn()) throw new SignInNeeded();
      if (!force && state.accessToken && Number(state.accessTokenExpiresAt) - REFRESH_MARGIN_MS > now()) return state.accessToken;
      const ep = await endpoints();
      const answer = await requestJson(ctx, ep.token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: formBody({ grant_type: 'refresh_token', refresh_token: state.refreshToken, client_id: state.clientId, resource }),
      });
      if (answer.ok && typeof answer.json?.access_token === 'string') {
        keepTokens(answer.json);
        save();
        return state.accessToken;
      }
      const why = oauthError(answer);
      if (answer.status === 400 || answer.status === 401 || why === 'invalid_grant' || why === 'invalid_client') {
        forgetTokens();
        save();
        throw new SignInNeeded('The JobMentis sign-in has ended (disconnected in JobMentis, or unused for 90 days).');
      }
      throw new Error(`JobMentis could not renew the sign-in just now (HTTP ${answer.status}). Try again in a moment.`);
    },

    /** The sign-in no longer works (a 401 after a refresh): drop the tokens, keep the app id. */
    expire() {
      forgetTokens();
      save();
    },

    /** End the connection in JobMentis (RFC 7009) and delete the local file. */
    async signOut() {
      let revoked = false;
      let reachable = true;
      if (state.refreshToken && state.clientId) {
        try {
          const ep = await endpoints();
          if (ep.revocation) {
            const answer = await requestJson(ctx, ep.revocation, {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: formBody({ token: state.refreshToken, token_type_hint: 'refresh_token', client_id: state.clientId }),
            });
            revoked = answer.ok;
            reachable = answer.ok;
          }
        } catch {
          reachable = false;
        }
      }
      const hadFile = existsSync(file);
      rmSync(file, { force: true });
      state = {};
      return { revoked, reachable, hadFile };
    },
  };
}

/**
 * What to tell the person when a sign-in is needed.
 * @param {string} url
 * @param {string} redirectUri
 * @param {string} hook  the hook they ran ("ingest" or "export")
 */
export function signInInstructions(url, redirectUri, hook) {
  const base = redirectUri.replace(/\/callback$/, '');
  return [
    'JobMentis: sign in once to connect career-ops to your JobMentis account.',
    '  1. Open this link in your browser, sign in to JobMentis if asked, and approve "career-ops":',
    `     ${url}`,
    `  2. Your browser then goes to an address that starts with ${base}/callback?code=`,
    '     That page does not load. This is expected: nothing runs there.',
    '     Copy the whole address from the address bar.',
    '  3. Within 5 minutes, run the same command again with that address:',
    `     JOBMENTIS_SIGNIN='<the address>' node plugins.mjs run jobmentis ${hook}`,
    '  The link is for this sign-in only. Running without JOBMENTIS_SIGNIN prints a new one.',
  ];
}
