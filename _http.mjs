// @ts-check
// One way to make a request through ctx.fetch and read the answer, whatever the status.
//
// career-ops' guarded ctx.fetch throws on a non-2xx answer (err.status, and a message
// "HTTP 400: <first 300 characters of the body>"). A plain fetch returns the Response.
// requestJson turns both into { ok, status, text, json, contentType }, so the OAuth and
// MCP code can read an error code (invalid_grant, 401) the same way in either case.

/**
 * @typedef {{ ok: boolean, status: number, text: string, json: any, contentType: string }} HttpAnswer
 */

/** @param {string} text */
export function tryJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/**
 * @param {any} ctx  the plugin ctx (only ctx.fetch is used)
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string | null, timeoutMs?: number }} [opts]
 * @returns {Promise<HttpAnswer>}
 */
export async function requestJson(ctx, url, opts = {}) {
  const { method = 'GET', headers = {}, body = null, timeoutMs = 20_000 } = opts;
  let res;
  try {
    res = await ctx.fetch(url, { method, headers, body, timeoutMs });
  } catch (err) {
    // The guarded fetch reports a non-2xx answer as an error carrying the status.
    const status = /** @type {any} */ (err)?.status;
    if (typeof status === 'number') {
      const message = String(/** @type {any} */ (err).message || '');
      const text = message.replace(/^HTTP \d+:?\s*/, '');
      return { ok: false, status, text, json: tryJson(text), contentType: '' };
    }
    throw err;
  }
  const text = await res.text();
  const contentType = (res.headers?.get?.('content-type') || '').toLowerCase();
  return { ok: res.ok, status: res.status, text, json: contentType.includes('json') || !contentType ? tryJson(text) : null, contentType };
}

/**
 * The OAuth error code of an answer (RFC 6749 5.2), read from the JSON body or, when the
 * guarded fetch cut the body short, from the text.
 * @param {HttpAnswer} answer
 */
export function oauthError(answer) {
  if (answer.json && typeof answer.json.error === 'string') return answer.json.error;
  const m = /"error"\s*:\s*"([^"]+)"/.exec(answer.text || '');
  return m ? m[1] : '';
}

/** @param {Record<string, string | undefined | null>} fields */
export function formBody(fields) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  return p.toString();
}
