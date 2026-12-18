// @ts-check
// The export: what to add to the JobMentis tracker and what to move, from the career-ops tracker
// snapshot and the jobs JobMentis already tracks (my_job_applications). Pure planning first, so
// the preview and the write are the same plan; then the write, in batches of 25 adds
// (add_jobs_to_tracker) and 100 changes (update_job_applications).
//
// Sent for a new job: title, employer, posting link, location, status, date applied.
// Sent for a change: the JobMentis job id, the new status, and the date applied when the job
// moves past Applied for the first time. Nothing else: no notes, scores, reports, CVs or PDFs.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { SignInNeeded } from './_auth.mjs';
import { readCap } from './_mcp.mjs';
import { DEFAULT_ADD_STATUSES, STATUS_MAP, careerOpsStatus, decideMove, impliesApplied } from './_status.mjs';

export const ADD_BATCH = 25;
export const UPDATE_BATCH = 100;
const TITLE_MAX = 200;
const PRE_APPLICATION = new Set(['Bookmarked', 'Preparing', 'Referral_Pending']);

/** Lower case, accents off, punctuation to spaces: for matching names, never for sending. @param {unknown} s */
export function textKey(s) {
  return String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const LEGAL_FORMS = /(^| )(inc|incorporated|ltd|limited|llc|llp|plc|gmbh|ag|sa|sas|srl|spa|bv|nv|ab|oy|corp|corporation|co|company)(?= |$)/g;

/** @param {unknown} s */
export function companyKey(s) {
  const k = textKey(s);
  return k.replace(LEGAL_FORMS, ' ').replace(/\s+/g, ' ').trim() || k;
}

/** @param {string} raw */
function fallbackUrlKey(raw) {
  try {
    const u = new URL(raw.trim());
    u.protocol = 'https:';
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|ref$|refid$|source$|src$|trk|gh_src$)/i.test(k)) u.searchParams.delete(k);
    return u.toString().replace(/\/$/, '');
  } catch {
    return '';
  }
}

/**
 * The key two links to one posting share: career-ops' own posting key when the ctx carries it
 * (ctx.aggregatorPostingId for LinkedIn and Indeed ids, ctx.normalizePostingUrl otherwise).
 * @param {any} ctx
 */
export function makeUrlKey(ctx) {
  return (/** @type {unknown} */ raw) => {
    if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return '';
    try {
      const agg = ctx?.aggregatorPostingId?.(raw);
      if (agg && agg.id) return `${agg.domain}#${agg.id}`;
    } catch { /* fall through */ }
    try {
      const k = ctx?.normalizePostingUrl?.(raw);
      if (typeof k === 'string' && k) return k;
    } catch { /* fall through */ }
    return fallbackUrlKey(raw);
  };
}

/** An http(s) address that parses: JobMentis refuses a whole batch over one malformed link. @param {unknown} s */
function isWebLink(s) {
  if (typeof s !== 'string' || !/^https?:\/\/\S+$/i.test(s.trim())) return false;
  try { return Boolean(new URL(s.trim()).hostname); } catch { return false; }
}

/** The YYYY-MM-DD a cell starts with, when it is a real calendar day. @param {unknown} s */
function dayOf(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s ?? '').trim());
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** Today in the local zone, as YYYY-MM-DD. */
export function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * When each tracker row first moved to a status that means it was sent, from career-ops'
 * status ledger (status-log.tsv: num, date, from, to, source, note). Rows with no ledger line
 * fall back to the tracker's own date column.
 * @param {string} dataRoot
 * @returns {Map<number, string>}
 */
export function readAppliedDates(dataRoot) {
  const out = new Map();
  for (const file of [path.join(dataRoot, 'data', 'status-log.tsv'), path.join(dataRoot, 'status-log.tsv')]) {
    if (!existsSync(file)) continue;
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split(/\r?\n/)) {
      const cells = line.split('\t');
      if (cells.length < 4) continue;
      const num = parseInt(cells[0], 10);
      const day = dayOf(cells[1]);
      const to = careerOpsStatus(cells[3]);
      if (!Number.isFinite(num) || !day || !to || !impliesApplied(to)) continue;
      const prev = out.get(num);
      if (!prev || day < prev) out.set(num, day);
    }
    break;
  }
  return out;
}

/**
 * The career-ops statuses whose rows may be added as new JobMentis jobs.
 * @param {unknown} setting  settings.statuses from config/plugins.yml
 */
export function addStatusesFrom(setting) {
  if (!Array.isArray(setting) || setting.length === 0) return new Set(DEFAULT_ADD_STATUSES);
  const out = new Set();
  for (const s of setting) {
    const label = careerOpsStatus(String(s));
    if (label && STATUS_MAP[label]) out.add(label);
  }
  return out.size ? out : new Set(DEFAULT_ADD_STATUSES);
}

/**
 * @typedef {{ num: string, company: string, role: string, url: string, location: string, label: string, target: string, dateApplied: string | null, urlKey: string, nameKey: string }} Candidate
 * @typedef {{ num: string, company: string, role: string, reason: string }} NotSent
 * @typedef {{ row: Candidate, item: Record<string, string> }} AddStep
 * @typedef {{ row: Candidate, job: any, item: Record<string, string> }} MoveStep
 * @typedef {{ adds: AddStep[], moves: MoveStep[], inStep: Array<{ row: Candidate, job: any, why: string }>, notSent: NotSent[], listed: number, truncated: boolean, rows: number }} Plan
 */

/**
 * Plan the export. Pure: the same inputs give the same plan, so the preview's code confirms
 * exactly what the write sends.
 * @param {ReadonlyArray<Record<string, string>>} rows  snapshot.applications
 * @param {{ jobs?: any[], truncated?: boolean } | null} listed  my_job_applications data
 * @param {{ urlKey: (s: unknown) => string, addStatuses: Set<string>, appliedDates?: Map<number, string>, today: string }} opts
 * @returns {Plan}
 */
export function buildPlan(rows, listed, opts) {
  const { urlKey, addStatuses, appliedDates = new Map(), today } = opts;
  /** @type {NotSent[]} */
  const notSent = [];
  /** @type {Candidate[]} */
  const candidates = [];

  for (const r of rows || []) {
    const num = String(r.num ?? '').trim();
    const company = String(r.company ?? '').replace(/\*\*/g, '').trim();
    const role = String(r.role ?? '').replace(/\*\*/g, '').trim();
    const base = { num, company, role };
    if (!company || !role) { notSent.push({ ...base, reason: 'no company or role' }); continue; }
    const label = careerOpsStatus(r.status);
    if (!label) { notSent.push({ ...base, reason: `status "${String(r.status ?? '').trim()}" is not a career-ops status` }); continue; }
    const target = STATUS_MAP[label];
    if (!target) { notSent.push({ ...base, reason: `${label} rows are never sent` }); continue; }
    const url = isWebLink(r.url) ? String(r.url).trim() : '';
    let dateApplied = null;
    if (impliesApplied(label)) {
      const n = parseInt(num, 10);
      const day = (Number.isFinite(n) ? appliedDates.get(n) : undefined) ?? dayOf(r.date);
      dateApplied = day && day <= today ? day : null;
    }
    candidates.push({
      num, company, role, url, location: String(r.location ?? '').trim(), label, target, dateApplied,
      urlKey: url ? urlKey(url) : '', nameKey: `${textKey(role)}|${companyKey(company)}`,
    });
  }

  // The same posting twice in the tracker: the last row is the current one.
  const lastByKey = new Map();
  candidates.forEach((c, i) => {
    if (c.urlKey) lastByKey.set(`u:${c.urlKey}`, i);
    lastByKey.set(`n:${c.nameKey}`, i);
  });
  const current = candidates.filter((c, i) => {
    const later = [c.urlKey ? lastByKey.get(`u:${c.urlKey}`) : i, lastByKey.get(`n:${c.nameKey}`)].find((j) => j !== undefined && j !== i);
    if (later !== undefined) notSent.push({ num: c.num, company: c.company, role: c.role, reason: `same job as #${candidates[later].num}, which is sent instead` });
    return later === undefined;
  });

  const jobs = Array.isArray(listed?.jobs) ? listed.jobs : [];
  const byUrl = new Map();
  const byName = new Map();
  for (const j of jobs) {
    const k = isWebLink(j.postingUrl) ? urlKey(j.postingUrl) : '';
    if (k && !byUrl.has(k)) byUrl.set(k, j);
    for (const who of [j.employer, j.agency]) {
      if (!who) continue;
      const nk = `${textKey(j.title)}|${companyKey(who)}`;
      if (!byName.has(nk)) byName.set(nk, j);
    }
  }

  /** @type {Plan} */
  const plan = { adds: [], moves: [], inStep: [], notSent, listed: jobs.length, truncated: listed?.truncated === true, rows: (rows || []).length };
  const claimed = new Map();
  for (const c of current) {
    const job = (c.urlKey && byUrl.get(c.urlKey)) || byName.get(c.nameKey) || null;
    if (job) {
      if (claimed.has(job.id)) {
        notSent.push({ num: c.num, company: c.company, role: c.role, reason: `JobMentis tracks it as the same job as #${claimed.get(job.id)}` });
        continue;
      }
      claimed.set(job.id, c.num);
      const d = decideMove(job.status, c.target);
      if (!d.move) { plan.inStep.push({ row: c, job, why: d.why }); continue; }
      /** @type {Record<string, string>} */
      const item = { job_id: String(job.id), status: c.target };
      if (c.dateApplied && PRE_APPLICATION.has(job.status || 'Bookmarked')) item.date_applied = c.dateApplied;
      plan.moves.push({ row: c, job, item });
      continue;
    }
    if (!addStatuses.has(c.label)) {
      notSent.push({ num: c.num, company: c.company, role: c.role, reason: c.label === 'Discarded'
        ? 'Discarded rows are not added (one JobMentis already tracks is archived)'
        : `${c.label} rows are not added (settings.statuses)` });
      continue;
    }
    /** @type {Record<string, string>} */
    const item = { title: c.role.slice(0, TITLE_MAX), company: c.company.slice(0, TITLE_MAX), status: c.target };
    if (c.url && c.url.length <= 2000) item.url = c.url;
    if (c.location) item.location = c.location.slice(0, TITLE_MAX);
    if (c.dateApplied) item.date_applied = c.dateApplied;
    plan.adds.push({ row: c, item });
  }
  return plan;
}

const LIST_PAGES_MAX = 40;

/**
 * Every job JobMentis tracks, closed ones included, read 50 a page (my_job_applications). Stops at
 * LIST_PAGES_MAX pages or the deadline; the plan then says the list was not complete.
 * @param {{ callTool: (name: string, args: object) => Promise<{ isError: boolean, message: string, text: string, data: any }> }} mcp
 * @param {{ deadline?: number, now?: () => number }} [opts]
 * @returns {Promise<{ jobs: any[], truncated: boolean, count: number }>}
 */
export async function listTrackedJobs(mcp, opts = {}) {
  const { deadline = Infinity, now = () => Date.now() } = opts;
  /** @type {any[]} */
  const jobs = [];
  /** @type {string | null} */
  let page = null;
  let count = 0;
  for (let n = 0; n < LIST_PAGES_MAX; n++) {
    /** @type {Record<string, unknown>} */
    const args = { include_closed: true };
    if (page) args.next_page = page;
    const res = await mcp.callTool('my_job_applications', args);
    if (res.isError) throw new Error(`JobMentis did not list your applications: ${res.message || res.text}`);
    const rows = Array.isArray(res.data?.jobs) ? res.data.jobs : [];
    for (const j of rows) {
      const id = j?.job_id ?? j?.id;
      if (id !== undefined && id !== null) jobs.push({ ...j, id: String(id) });
    }
    count = Number(res.data?.count) || jobs.length;
    const next = typeof res.data?.next_page === 'string' && res.data.next_page ? res.data.next_page : null;
    if (!next && res.data?.truncated !== true) return { jobs, truncated: false, count };
    // A page that adds nothing, or points back at itself, would loop: stop and say the list is incomplete.
    if (!next || next === page || rows.length === 0 || now() > deadline) break;
    page = next;
  }
  return { jobs, truncated: true, count };
}

/** A short code for exactly these writes: what JOBMENTIS_CONFIRM must repeat. @param {Plan} plan */
export function planCode(plan) {
  const payload = JSON.stringify({ adds: plan.adds.map((a) => a.item), moves: plan.moves.map((m) => m.item) });
  return createHash('sha256').update(payload).digest('hex').slice(0, 8);
}

const WHY = /** @type {Record<string, string>} */ ({
  same: 'same status',
  jobmentis_further: 'further along in JobMentis, left as is',
  closed_in_jobmentis: 'closed in JobMentis, left as is',
});

/**
 * @param {Plan} plan
 * @param {{ code: string, dryRun?: boolean, canWrite?: boolean, maxLines?: number }} opts
 */
export function previewLines(plan, opts) {
  const { code, dryRun = false, canWrite = true, maxLines = Infinity } = opts;
  const out = [];
  out.push(`JobMentis export preview: nothing has been sent.`);
  out.push(`  ${plan.rows} tracker rows. To add: ${plan.adds.length}. To move: ${plan.moves.length}. Already in step: ${plan.inStep.length}. Not sent: ${plan.notSent.length}.`);
  let shown = 0;
  const more = (n) => { if (n > 0) out.push(`    ... and ${n} more`); };
  if (plan.adds.length) {
    out.push('  Add to JobMentis:');
    for (const a of plan.adds) {
      if (shown++ >= maxLines) { more(plan.adds.length - maxLines); break; }
      const i = a.item;
      out.push(`    #${a.row.num} ${i.company} | ${i.title} | ${i.status}${i.date_applied ? `, applied ${i.date_applied}` : ''}${i.location ? ` | ${i.location}` : ''}${i.url ? ` | ${i.url}` : ''}`);
    }
  }
  if (plan.moves.length) {
    out.push('  Move in JobMentis:');
    shown = 0;
    for (const m of plan.moves) {
      if (shown++ >= maxLines) { more(plan.moves.length - maxLines); break; }
      out.push(`    #${m.row.num} ${m.row.company} | ${m.row.role} | ${m.job.status || 'Bookmarked'} -> ${m.item.status}${m.item.date_applied ? `, applied ${m.item.date_applied}` : ''}`);
    }
  }
  const inStep = countBy(plan.inStep.map((s) => WHY[s.why] || s.why));
  if (inStep.length) out.push(`  Already in step: ${inStep.join('; ')}.`);
  const notSent = countBy(plan.notSent.map((n) => n.reason.replace(/#\S+/g, '#N')));
  if (notSent.length) out.push(`  Not sent: ${notSent.join('; ')}.`);
  if (plan.truncated) {
    out.push(`  JobMentis listed ${plan.listed} of your jobs, not all of them. A row shown as new may already be tracked: JobMentis does not add it twice, and a status change for such a row is reported after the send, never made.`);
  }
  out.push('  Sent per new job: title, employer, posting link, location, status, date applied. Per move: the JobMentis job id, the status, and the date applied when it first moves past Applied.');
  out.push('  Never sent: notes, scores, reports, CVs, cover letters, PDFs.');
  if (plan.adds.length + plan.moves.length === 0) {
    out.push('  Nothing to send: JobMentis is in step with your tracker.');
  } else if (dryRun) {
    out.push(`  This was a --dry-run. To send exactly this, run without --dry-run: JOBMENTIS_CONFIRM=${code} node plugins.mjs run jobmentis export`);
  } else {
    out.push('  To send exactly this, run:');
    out.push(`    JOBMENTIS_CONFIRM=${code} node plugins.mjs run jobmentis export`);
    out.push('  The code is for this preview only: if the tracker or JobMentis changes, a new preview is shown instead.');
  }
  if (!canWrite) out.push('  This JobMentis connection is read only. Sign out (JOBMENTIS_SIGNOUT=1) and sign in again with "Let it make changes" on to send.');
  return out;
}

/** @param {string[]} reasons */
function countBy(reasons) {
  const m = new Map();
  for (const r of reasons) m.set(r, (m.get(r) || 0) + 1);
  return [...m].map(([r, n]) => `${n} ${r}`);
}

/** @template T @param {T[]} items @param {number} size @returns {T[][]} */
function chunks(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Send one batch. A daily cap that still fits part of the batch sends that part once.
 * @param {{ callTool: (name: string, args: object) => Promise<{ isError: boolean, message: string, text: string, data: any, code?: string | null, details?: any }> }} mcp
 * @param {string} tool @param {string} key @param {object[]} items
 */
async function sendBatch(mcp, tool, key, items) {
  const first = await mcp.callTool(tool, { [key]: items });
  if (!first.isError) return { sent: items.length, answer: first, stop: null };
  const reason = first.message || first.text;
  const cap = readCap(reason, first);
  if (cap.capped && cap.fits > 0 && cap.fits < items.length) {
    const part = await mcp.callTool(tool, { [key]: items.slice(0, cap.fits) });
    if (!part.isError) return { sent: cap.fits, answer: part, stop: reason };
  }
  return { sent: 0, answer: first, stop: reason };
}

/**
 * Write the plan: moves, then adds, then the moves JobMentis's own duplicate check revealed
 * (a row it already tracked beyond the jobs it listed). Stops at a refusal or the deadline.
 * @param {Parameters<typeof sendBatch>[0]} mcp
 * @param {Plan} plan
 * @param {{ log: (...a: any[]) => void, deadline?: number, now?: () => number }} opts
 */
export async function applyPlan(mcp, plan, opts) {
  const { log, deadline = Infinity, now = () => Date.now() } = opts;
  const result = { pushed: 0, added: 0, moved: 0, alreadyTracked: 0, notChanged: 0, left: 0, stoppedBecause: /** @type {string | null} */ (null), signInEnded: /** @type {string | null} */ (null) };
  let batches = 0;
  const outOfTime = () => batches > 0 && now() > deadline;

  /** @param {Record<string, string>[]} items */
  async function sendMoves(items) {
    const queue = chunks(items, UPDATE_BATCH);
    for (let b = 0; b < queue.length; b++) {
      if (result.stoppedBecause) { result.left += queue[b].length; continue; }
      if (outOfTime()) { result.stoppedBecause = 'time'; result.left += queue[b].length; continue; }
      batches++;
      const { sent, answer, stop } = await sendBatch(mcp, 'update_job_applications', 'changes', queue[b]);
      for (const c of (answer.isError ? [] : answer.data?.changes) || []) {
        if (c.error) result.notChanged++;
        else if (c.changed) result.moved++;
      }
      result.left += queue[b].length - sent;
      if (stop) result.stoppedBecause = stop;
    }
  }

  /** Moves the confirmed preview did not show: reported, never sent. @type {string[]} */
  const followUps = [];
  try {
  await sendMoves(plan.moves.map((m) => m.item));

  const addQueue = chunks(plan.adds, ADD_BATCH);
  for (const batch of addQueue) {
    if (result.stoppedBecause) { result.left += batch.length; continue; }
    if (outOfTime()) { result.stoppedBecause = 'time'; result.left += batch.length; continue; }
    batches++;
    const { sent, answer, stop } = await sendBatch(mcp, 'add_jobs_to_tracker', 'jobs', batch.map((a) => a.item));
    for (const j of (answer.isError ? [] : answer.data?.jobs) || []) {
      const step = batch[(Number(j.row) || 0) - 1];
      if (j.added) result.added++;
      else if (j.alreadyTracked) {
        result.alreadyTracked++;
        if (step && j.id && decideMove(j.status, step.item.status).move) {
          followUps.push(`    #${step.row.num} ${step.row.company} | ${step.row.role} | ${j.status || 'Bookmarked'} -> ${step.item.status}`);
        }
      } else if (j.error) result.notChanged++;
    }
    result.left += batch.length - sent;
    if (stop) result.stoppedBecause = stop;
  }

  } catch (err) {
    // A sign-in that ends mid-run must not hide the batches already written.
    if (!(err instanceof SignInNeeded)) throw err;
    result.signInEnded = err.message;
    result.left = plan.adds.length + plan.moves.length - result.added - result.moved - result.alreadyTracked - result.notChanged;
  }

  result.pushed = result.added + result.moved;
  const parts = [`${result.added} added`, `${result.moved} moved`];
  if (result.alreadyTracked) parts.push(`${result.alreadyTracked} already tracked`);
  if (result.notChanged) parts.push(`${result.notChanged} refused by JobMentis`);
  log(`JobMentis export: ${parts.join(', ')}.`);
  if (followUps.length) {
    log(`  JobMentis already tracks ${followUps.length} job${followUps.length === 1 ? '' : 's'} it did not list, so ${followUps.length === 1 ? 'its' : 'their'} status was NOT changed. Proposed, not sent:`);
    for (const line of followUps) log(line);
  }
  if (result.signInEnded) log(`  The JobMentis sign-in ended during the send. ${result.left} left; the writes above went through.`);
  if (result.stoppedBecause === 'time') {
    log(`  Stopped before the time limit with ${result.left} left. Run the export again for a new preview of the rest.`);
  } else if (result.stoppedBecause) {
    log(`  Stopped with ${result.left} left. JobMentis said: ${result.stoppedBecause}`);
  }
  return result;
}
