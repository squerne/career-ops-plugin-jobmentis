// @ts-check
// JobMentis for career-ops: keep the JobMentis tracker in step with the career-ops tracker
// (export), and bring the person's stored JobMentis job matches into the pipeline (ingest).
//
//   node plugins.mjs run jobmentis export      # preview; nothing is sent
//   JOBMENTIS_CONFIRM=<code> node plugins.mjs run jobmentis export   # send that preview
//   node plugins.mjs run jobmentis ingest      # job matches -> data/pipeline.md
//   JOBMENTIS_SIGNOUT=1 node plugins.mjs run jobmentis ingest        # end the connection
//
// Everything goes through ctx.fetch to the hosts in manifest.json. The engine, never this
// plugin, writes the pipeline. Sign-in: see _auth.mjs.

import { SignInNeeded, createSession, signInInstructions } from './_auth.mjs';
import { createMcpClient } from './_mcp.mjs';
import { addStatusesFrom, applyPlan, buildPlan, listTrackedJobs, localDay, makeUrlKey, planCode, previewLines, readAppliedDates } from './_export.mjs';

export const VERSION = '0.1.0';
const MATCH_PAGES_MAX = 5;
const INGEST_BUDGET_MS = 9_000;

/** @param {unknown} v */
const isOn = (v) => typeof v === 'string' && /^(1|true|yes|on)$/i.test(v.trim());

/** @param {any} ctx */
const logger = (ctx) => (typeof ctx?.log === 'function' ? ctx.log : console.log);

/**
 * Start a sign-in and print what to do, or say why it cannot start.
 * @param {any} ctx @param {ReturnType<typeof createSession>} session @param {string} hook
 */
async function askToSignIn(ctx, session, hook) {
  const log = logger(ctx);
  try {
    const { url, redirectUri } = await session.startSignIn();
    for (const line of signInInstructions(url, redirectUri, hook)) log(line);
  } catch (err) {
    log(`JobMentis: sign-in could not start. ${/** @type {Error} */ (err).message}`);
  }
}

/**
 * Handle sign-out and a pasted sign-in answer, then return a ready client, or null when the
 * person has something to do first (it has been printed).
 * @param {any} ctx @param {string} hook @param {any} [deps]
 */
export async function connect(ctx, hook, deps = {}) {
  const log = logger(ctx);
  const env = ctx?.env || {};
  const session = createSession(ctx, deps);

  if (isOn(env.JOBMENTIS_SIGNOUT)) {
    if (ctx.dryRun) { log('JobMentis: --dry-run, so the connection was kept. Run without --dry-run to sign out.'); return null; }
    const r = await session.signOut();
    if (r.revoked) log('JobMentis: signed out. The connection is ended in JobMentis and the local sign-in file is deleted.');
    else if (r.hadFile && !r.reachable) log('JobMentis: the local sign-in file is deleted, but JobMentis could not be reached to end the connection. End it in JobMentis: Account > Connected AI apps > Disconnect.');
    else log('JobMentis: signed out (there was no active connection).');
    log('Remove JOBMENTIS_SIGNOUT before the next run.');
    return null;
  }

  const pasted = typeof env.JOBMENTIS_SIGNIN === 'string' ? env.JOBMENTIS_SIGNIN.trim() : '';
  if (pasted && !session.signedIn) {
    try {
      await session.finishSignIn(pasted);
      log(`JobMentis: signed in${session.canWrite ? '' : ' (read only: the export cannot send)'}. JOBMENTIS_SIGNIN is no longer needed.`);
    } catch (err) {
      log(`JobMentis: sign-in did not complete. ${/** @type {Error} */ (err).message}`);
      await askToSignIn(ctx, session, hook);
      return null;
    }
  } else if (pasted) {
    log('JobMentis: already signed in, so JOBMENTIS_SIGNIN was not used. You can remove it.');
  }

  if (!session.signedIn) {
    await askToSignIn(ctx, session, hook);
    return null;
  }
  return { session, mcp: createMcpClient(ctx, session, { clientVersion: VERSION, ...(deps.mcp || {}) }) };
}

/**
 * The engine's own export time limit (plugins.mjs: 3 s a row, between 15 s and 120 s). New
 * batches stop starting well before it.
 * @param {number} rows
 */
export function exportBudgetMs(rows) {
  const limit = Math.min(120_000, Math.max(15_000, rows * 3_000));
  return Math.floor(limit * 0.6);
}

/** @param {any} ctx @param {unknown} err @param {string} hook */
async function onSignInEnded(ctx, err, hook) {
  if (!(err instanceof SignInNeeded)) throw err;
  logger(ctx)(`JobMentis: ${err.message}`);
  await askToSignIn(ctx, createSession(ctx), hook);
}

export default {
  /**
   * Preview, or with JOBMENTIS_CONFIRM set to the preview's code, send the tracker to JobMentis.
   * @param {{ applications?: ReadonlyArray<Record<string, string>> }} snapshot
   * @param {any} ctx
   */
  async export(snapshot, ctx) {
    const started = Date.now();
    const log = logger(ctx);
    const rows = Array.isArray(snapshot?.applications) ? snapshot.applications : [];
    const client = await connect(ctx, 'export');
    if (!client) return { pushed: 0 };
    try {
      const listed = await listTrackedJobs(client.mcp, { deadline: started + Math.floor(exportBudgetMs(rows.length) / 2) });
      const plan = buildPlan(rows, listed, {
        urlKey: makeUrlKey(ctx),
        addStatuses: addStatusesFrom(ctx?.settings?.statuses),
        appliedDates: readAppliedDates(ctx?.dataRoot || process.cwd()),
        today: localDay(),
      });
      const code = planCode(plan);
      const confirm = String(ctx?.env?.JOBMENTIS_CONFIRM || '').trim();
      const writes = plan.adds.length + plan.moves.length;
      const send = writes > 0 && !ctx?.dryRun && confirm === code && client.session.canWrite;
      if (!send) {
        for (const line of previewLines(plan, { code, dryRun: !!ctx?.dryRun, canWrite: client.session.canWrite })) log(line);
        if (confirm && confirm !== code && writes > 0 && !ctx?.dryRun) {
          log(`  JOBMENTIS_CONFIRM=${confirm} does not match this preview (the tracker or JobMentis changed since). Nothing was sent.`);
        }
        return { pushed: 0, preview: true, code };
      }
      const result = await applyPlan(client.mcp, plan, { log, deadline: started + exportBudgetMs(rows.length) });
      // Report what was written first; then ask for a new sign-in.
      if (result.signInEnded) await onSignInEnded(ctx, new SignInNeeded(result.signInEnded), 'export');
      return result;
    } catch (err) {
      await onSignInEnded(ctx, err, 'export');
      return { pushed: 0 };
    }
  },

  /**
   * The person's stored JobMentis job matches, as Job[] for the pipeline.
   * @param {any} ctx
   */
  async ingest(ctx) {
    const started = Date.now();
    const log = logger(ctx);
    const client = await connect(ctx, 'ingest');
    if (!client) return [];
    const newOnly = ctx?.settings?.newOnly === true;
    const maxPages = Math.max(1, Math.min(MATCH_PAGES_MAX, Number(ctx?.settings?.maxPages) || MATCH_PAGES_MAX));
    /** @type {Array<{ title: string, url: string, company: string, location: string }>} */
    const jobs = [];
    try {
      /** @type {string | null} */
      let page = null;
      let pages = 0;
      let total = 0;
      do {
        /** @type {Record<string, unknown>} */
        const args = {};
        if (newOnly) args.new_only = true;
        if (page) args.next_page = page;
        const res = await client.mcp.callTool('my_job_matches', args);
        if (res.isError) {
          log(`JobMentis did not share job matches: ${res.message || res.text}`);
          break;
        }
        total = Number(res.data?.count) || total;
        for (const m of Array.isArray(res.data?.matches) ? res.data.matches : []) {
          const url = typeof m?.postingUrl === 'string' ? m.postingUrl.trim() : '';
          const title = typeof m?.title === 'string' ? m.title.trim() : '';
          if (!title || !/^https?:\/\//i.test(url)) continue;
          jobs.push({ title, url, company: String(m.company ?? '').trim(), location: String(m.location ?? '').trim() });
        }
        page = typeof res.data?.next_page === 'string' && res.data.next_page ? res.data.next_page : null;
        pages++;
      } while (page && pages < maxPages && Date.now() - started < INGEST_BUDGET_MS);
      log(`JobMentis: ${jobs.length} job match${jobs.length === 1 ? '' : 'es'} with a posting link read${total > jobs.length && page ? ` (the best ${pages * 20} of ${total})` : ''}.`);
      return jobs;
    } catch (err) {
      await onSignInEnded(ctx, err, 'ingest');
      return jobs;
    }
  },
};
