// @ts-check
// career-ops statuses (templates/states.yml) and how each maps to a JobMentis tracker status
// (TRACKER_STATUSES in JobMentis: Bookmarked, Preparing, Referral_Pending, Applied, Interviewing,
// Negotiating, Offer_Received, Offer_Accepted, Rejected, Position_Closed, No_Answer, Archived).
//
// The aliases are copied from career-ops' states.yml so a localized or legacy cell ("Aplicado",
// "**Interview** 2026-02-10") reads as its canonical state. A plugin cannot import career-ops'
// own reader, so this list is kept by hand; an unknown status is reported and never sent.

/** @type {Array<{ label: string, aliases: string[] }>} */
const CAREER_OPS_STATES = [
  { label: 'Evaluated', aliases: ['evaluada', 'condicional', 'hold', 'evaluar', 'verificar', 'değerlendirildi', 'degerlendirildi', '已评估', '已評估'] },
  { label: 'Speculative', aliases: ['spec', 'gambit'] },
  { label: 'Applied', aliases: ['aplicado', 'enviada', 'aplicada', 'sent', 'başvuruldu', 'basvuruldu', '已投递', '已申请', '已投遞', '已申請'] },
  { label: 'Responded', aliases: ['respondido', 'yanıt verildi', 'yanıt_verildi', 'yanit verildi', 'yanit_verildi', '已回复', '已回覆'] },
  { label: 'Assessment', aliases: ['screening', 'online assessment', 'online_assessment', 'online screening', '笔试', '测评', '筆試', '測評'] },
  { label: 'Interview', aliases: ['entrevista', 'mülakat', 'mulakat', '面试', '面試'] },
  { label: 'Offer', aliases: ['oferta', 'teklif', '录用', '錄用'] },
  { label: 'Rejected', aliases: ['rechazado', 'rechazada', 'reddedildi', '已拒绝', '被拒', '已拒絕'] },
  { label: 'Discarded', aliases: ['descartado', 'descartada', 'cerrada', 'cancelada', 'iptal edildi', 'iptal_edildi', 'ıptal edildi', 'ıptal_edildi', 'lapsed', '已放弃', '放弃', '已关闭', '已放棄', '放棄', '已關閉'] },
  { label: 'SKIP', aliases: ['no_aplicar', 'no aplicar', 'skip', 'monitor', 'geo blocker', 'geo_blocker', 'uygun değil', 'uygun_değil', 'uygun degil', 'uygun_degil', '不投', '跳过', '跳過'] },
  { label: 'Hired', aliases: ['contratado', 'contratada', 'hired', 'accepted', 'accept', 'kabul edildi', 'kabul_edildi', 'işe alındı', 'ise alindi', 'işe alindi', '已入职', '已入職'] },
];

/**
 * career-ops status -> JobMentis status. null: never sent.
 * Responded stays Applied: a reply is not yet an interview, and the export never claims one.
 * @type {Record<string, string | null>}
 */
export const STATUS_MAP = Object.freeze({
  Evaluated: 'Bookmarked',
  Speculative: 'Applied',
  Applied: 'Applied',
  Responded: 'Applied',
  Assessment: 'Interviewing',
  Interview: 'Interviewing',
  Offer: 'Offer_Received',
  Hired: 'Offer_Accepted',
  Rejected: 'Rejected',
  Discarded: 'Archived',
  SKIP: null,
});

/** career-ops statuses a row must be in to be ADDED as a new JobMentis job, unless settings.statuses says otherwise. */
export const DEFAULT_ADD_STATUSES = Object.freeze(['Evaluated', 'Speculative', 'Applied', 'Responded', 'Assessment', 'Interview', 'Offer', 'Hired', 'Rejected']);

/** career-ops statuses that mean an application went out, so the row's date is sent as date_applied. */
const APPLIED_STATES = new Set(['Speculative', 'Applied', 'Responded', 'Assessment', 'Interview', 'Offer', 'Hired', 'Rejected']);

export const CLOSED_STATUSES = new Set(['Rejected', 'Position_Closed', 'No_Answer', 'Archived']);

/** Order of the open JobMentis stages. Negotiating and Offer_Received count as one step. */
const OPEN_RANK = /** @type {Record<string, number>} */ ({
  Bookmarked: 0, Preparing: 1, Referral_Pending: 1, Applied: 2, Interviewing: 3, Negotiating: 4, Offer_Received: 4, Offer_Accepted: 5,
});

const LOOKUP = new Map();
for (const s of CAREER_OPS_STATES) {
  LOOKUP.set(s.label.toLowerCase(), s.label);
  for (const a of s.aliases) LOOKUP.set(a.toLowerCase(), s.label);
}

/**
 * The canonical career-ops status of a tracker cell, or null when it is not one.
 * @param {string | undefined | null} raw
 */
export function careerOpsStatus(raw) {
  let s = String(raw ?? '').replace(/\*\*/g, '').trim();
  s = s.replace(/\s+\d{4}-\d{2}-\d{2}\b.*$/, '').trim().toLowerCase();
  if (!s) return null;
  if (/^(duplicado|dup\b|repost)/.test(s)) return 'Discarded';
  return LOOKUP.get(s) ?? LOOKUP.get(s.replace(/\s+/g, '_')) ?? LOOKUP.get(s.replace(/_/g, ' ')) ?? null;
}

/** @param {string} label */
export function impliesApplied(label) {
  return APPLIED_STATES.has(label);
}

/** @param {string | null | undefined} status */
export function isOpen(status) {
  return !status || !CLOSED_STATUSES.has(status);
}

/**
 * Whether a job JobMentis already tracks should move to the status career-ops gives it.
 * The export moves a job forward, or closes an open one; it never moves one back and never
 * reopens a job JobMentis has closed.
 * @param {string | null | undefined} current  JobMentis status (missing = Bookmarked)
 * @param {string} target  JobMentis status from STATUS_MAP
 * @returns {{ move: boolean, why: string }}
 */
export function decideMove(current, target) {
  const from = current || 'Bookmarked';
  if (from === target) return { move: false, why: 'same' };
  const targetClosed = CLOSED_STATUSES.has(target);
  if (CLOSED_STATUSES.has(from)) {
    if (targetClosed && from === 'No_Answer' && target === 'Rejected') return { move: true, why: 'outcome' };
    return { move: false, why: 'closed_in_jobmentis' };
  }
  if (targetClosed) return { move: true, why: 'closed' };
  const a = OPEN_RANK[from] ?? 0;
  const b = OPEN_RANK[target] ?? 0;
  return b > a ? { move: true, why: 'forward' } : { move: false, why: 'jobmentis_further' };
}
