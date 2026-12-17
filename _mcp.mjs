// @ts-check
// A small JSON-RPC client for the JobMentis MCP endpoint (https://www.jobmentis.com/api/mcp),
// over ctx.fetch. It speaks the 2025-era shape of the protocol: one `initialize` per run, the
// `notifications/initialized` notice, then `tools/call` requests carrying the negotiated version
// in the `mcp-protocol-version` header. The server is stateless and answers in JSON (an
// event-stream answer is read too). A 401 refreshes the token once and retries; a second 401
// means the sign-in has ended.
//
// JobMentis answers a tool call with one text block: a sentence, then the data as JSON after a
// blank line. A refused call (a daily cap, a read-only connection, a feature the plan lacks)
// comes back with isError and a sentence that says why.

import { SignInNeeded } from './_auth.mjs';
import { requestJson } from './_http.mjs';

export const PROTOCOL_VERSION = '2025-11-25';

/**
 * Split a tool's text into its sentence and its JSON data, when it has some.
 * @param {string} text
 * @returns {{ message: string, data: any }}
 */
export function splitToolText(text) {
  const parts = String(text || '').split('\n\n');
  for (let i = 0; i < parts.length; i++) {
    const tail = parts.slice(i).join('\n\n').trim();
    if (!tail.startsWith('{') && !tail.startsWith('[')) continue;
    try {
      return { message: parts.slice(0, i).join('\n\n').trim(), data: JSON.parse(tail) };
    } catch { /* not the data block; keep looking */ }
  }
  return { message: String(text || '').trim(), data: null };
}

/**
 * A tool result as the plugin reads it. JobMentis puts the same answer in `structuredContent`:
 * `{ ok: true, message, data }`, or `{ ok: false, error: { code, message, ...details } }` for a
 * refusal. The data comes from there; the text is the fallback for a server that sends none, or
 * for an answer whose data was too long to repeat (`truncated`).
 * @param {any} result  the JSON-RPC result of tools/call
 * @param {string} text  its text blocks, joined
 * @returns {{ isError: boolean, text: string, message: string, data: any, code: string | null, details: any }}
 */
export function readToolResult(result, text) {
  const fromText = splitToolText(text);
  const sc = result?.structuredContent;
  const isError = result?.isError === true || (sc && sc.ok === false);
  if (sc && typeof sc === 'object' && typeof sc.ok === 'boolean') {
    if (!sc.ok) {
      const err = sc.error && typeof sc.error === 'object' ? sc.error : {};
      return { isError: true, text, message: String(err.message || fromText.message || text).trim(), data: null, code: typeof err.code === 'string' ? err.code : null, details: err };
    }
    return { isError, text, message: typeof sc.message === 'string' ? sc.message : fromText.message, data: sc.data ?? fromText.data, code: null, details: null };
  }
  return { isError, text, message: fromText.message, data: fromText.data, code: null, details: null };
}

/**
 * Whether a refused write is a daily cap, and how many items would still fit today: from the
 * refusal's code and details when JobMentis sent them, else from its sentence.
 * @param {string} text
 * @param {{ code?: string | null, details?: any }} [structured]
 */
export function readCap(text, structured = {}) {
  const { code = null, details = null } = structured;
  if (code === 'too_many_items' && Number.isFinite(Number(details?.maxItems))) return { capped: true, fits: Number(details.maxItems) };
  if (code === 'daily_actions_used' || code === 'tool_limit_used') return { capped: true, fits: 0 };
  const fits = /Send at most (\d+) items/i.exec(text || '');
  if (fits) return { capped: true, fits: Number(fits[1]) };
  if (/used today's|resets at/i.test(text || '')) return { capped: true, fits: 0 };
  return { capped: false, fits: 0 };
}

/**
 * The last JSON-RPC message in an event-stream body, preferring the one answering `id`.
 * @param {string} body @param {number} id
 */
function messageFromEventStream(body, id) {
  let found = null;
  for (const block of String(body || '').split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) continue;
    try {
      const msg = JSON.parse(data);
      if (msg && (msg.id === id || found === null)) found = msg;
    } catch { /* a keep-alive or a partial line */ }
  }
  return found;
}

/**
 * @param {any} ctx  the plugin ctx (fetch)
 * @param {{ origin: string, accessToken: (o?: { force?: boolean }) => Promise<string>, expire: () => void }} session
 * @param {{ clientVersion?: string, timeoutMs?: number }} [opts]
 */
export function createMcpClient(ctx, session, opts = {}) {
  const { clientVersion = '0.1.0', timeoutMs = 60_000 } = opts;
  const endpoint = `${session.origin}/api/mcp`;
  /** @type {string | null} */
  let negotiated = null;
  let nextId = 1;

  /** @param {object} message @param {boolean} withVersion */
  async function post(message, withVersion) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await session.accessToken({ force: attempt > 0 });
      /** @type {Record<string, string>} */
      const headers = {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      };
      if (withVersion && negotiated) headers['mcp-protocol-version'] = negotiated;
      const answer = await requestJson(ctx, endpoint, { method: 'POST', headers, body: JSON.stringify(message), timeoutMs });
      if (answer.status === 401) {
        if (attempt === 0) continue;
        session.expire();
        throw new SignInNeeded('JobMentis no longer accepts this sign-in (it may have been disconnected in Account > Connected AI apps).');
      }
      if (answer.status === 429) throw new Error('JobMentis asked to slow down (HTTP 429). Nothing more was sent; run again later.');
      if (answer.status === 403 || answer.status === 404) throw new Error(`JobMentis is not available at ${endpoint} for this account (HTTP ${answer.status}).`);
      if (!answer.ok) throw new Error(`JobMentis answered HTTP ${answer.status}${answer.text ? `: ${answer.text.slice(0, 200)}` : ''}`);
      return answer;
    }
    throw new Error('unreachable');
  }

  /** @param {import('./_http.mjs').HttpAnswer} answer @param {number} id */
  function resultOf(answer, id) {
    const msg = answer.json ?? (answer.contentType.includes('event-stream') ? messageFromEventStream(answer.text, id) : null);
    if (!msg || typeof msg !== 'object') throw new Error('JobMentis sent an answer this plugin cannot read.');
    if (msg.error) throw new Error(`JobMentis could not run the request (${msg.error.code}: ${msg.error.message}).`);
    return msg.result;
  }

  async function initialize() {
    if (negotiated) return;
    const id = nextId++;
    const answer = await post({
      jsonrpc: '2.0', id, method: 'initialize',
      params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'career-ops-plugin-jobmentis', version: clientVersion } },
    }, false);
    const result = resultOf(answer, id);
    negotiated = typeof result?.protocolVersion === 'string' ? result.protocolVersion : PROTOCOL_VERSION;
    await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, true);
  }

  /**
   * @param {string} name @param {object} args
   * @returns {Promise<{ isError: boolean, text: string, message: string, data: any, code: string | null, details: any }>}
   */
  async function callTool(name, args) {
    await initialize();
    const id = nextId++;
    const answer = await post({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }, true);
    const result = resultOf(answer, id);
    const text = (Array.isArray(result?.content) ? result.content : [])
      .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n\n');
    return readToolResult(result, text);
  }

  return {
    callTool,
    get protocolVersion() { return negotiated; },
  };
}
