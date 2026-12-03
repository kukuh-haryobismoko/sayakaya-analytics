// Ported from server/schedules.js — see that file for the full rationale
// (host-agnostic execution via a plain HTTP endpoint, the queue table for
// large recipient pools, WIB frequency math). If you change this, change
// server/schedules.js too (or vice versa) — the two are not auto-synced,
// though both point at the same dashboard_scheduled_jobs/
// dashboard_schedule_otps/dashboard_schedule_queue tables, so a schedule
// created via one backend is visible/editable on both.

import crypto from 'node:crypto';
import { runQuery } from './bigquery.ts';
import * as Q from './queries.ts';
import { val } from './pdf.ts';
import * as Mail from './mail.ts';
import { logEvent } from './auth.ts';
import { buildFundPerformancePdf, fundScopeLabel, statementDocsLabel, buildStatementAttachments, previousMonthYYYYMM, wibMonthYYYYMM, wibPrevMonthEnd, statementMonthRange, type FundFilter } from './report-helpers.ts';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const MAX_OTP_ATTEMPTS = 5;
const OTP_TTL_MS = 10 * 60 * 1000;
const JAKARTA_OFFSET_MIN = 7 * 60;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_FREQUENCIES = new Set(['daily', 'weekly', 'monthly_last_day', 'monthly_day', 'once', 'on_date']);
const RUN_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
// Message safe to show the user (the API's generic 500 line hides everything else).
const userError = (m: string) => Object.assign(new Error(m), { expose: true });

function jktDateStr(d: Date): string { return new Date(d.getTime() + JAKARTA_OFFSET_MIN * 60000).toISOString().slice(0, 10); }

// Validate schedule params at the trust boundary (requestOtp). Throws userError.
// shortcut: groups turned off for now (230k-320k people, mostly nothing to send); delete from this set (and RECIPIENT_POOLS_OFF in public/app.js) to allow again.
const POOLS_OFF = new Set(['all_aum', 'all_registered']);
function validateSchedule(p: any): void {
  if (POOLS_OFF.has(p.recipientType)) throw userError('This recipient group is turned off for now. Pick verified investors holding an active fund instead.');
  const freq = String(p.frequency || '').trim();
  if (!VALID_FREQUENCIES.has(freq)) throw userError('Invalid frequency. Must be one of: daily, weekly, monthly_last_day, monthly_day, once, on_date.');
  if (freq === 'weekly') {
    const dow = Number(p.dayOfWeek);
    if (!Number.isInteger(dow) || dow < 0 || dow > 6) throw userError('dayOfWeek must be an integer 0..6 (Sun..Sat) for weekly schedules.');
  }
  if (freq === 'monthly_day') {
    const dom = Number(p.dayOfMonth);
    if (!Number.isInteger(dom) || dom < 1 || dom > 31) throw userError('dayOfMonth must be an integer 1..31 for monthly_day schedules.');
  }
  if (freq === 'on_date' && !/^\d{4}-\d{2}-\d{2}$/.test(String(p.runDate || ''))) throw userError('runDate must be YYYY-MM-DD for on_date sends.');
  if (p.portfolioBasis && !['live', 'prev_month_end'].includes(p.portfolioBasis)) throw userError('Invalid portfolioBasis.');
  if (p.statementPeriod && !['prev_month', 'current_month'].includes(p.statementPeriod)) throw userError('Invalid statementPeriod.');
  if (p.runTime && !RUN_TIME_RE.test(String(p.runTime).trim())) {
    throw userError('runTime must be HH:MM (24h, WIB), e.g. "08:00".');
  }
}

// Queue rows one runner claims per call (dashboard_claim_queue). A statement
// builds its own PDFs and an edge function gets ~2 s of CPU per request;
// fund performance shares one PDF. pg_cron starts several runners at once
// (migration 20261013130000), so throughput comes from parallel runners,
// not from big chunks.
const DRAIN_LIMIT: Record<string, number> = {
  statement: Number(Deno.env.get('SCHEDULE_DRAIN_LIMIT_STATEMENT')) || 10,
  fund_performance: Number(Deno.env.get('SCHEDULE_DRAIN_LIMIT_FUND_PERFORMANCE')) || 50,
};
// Emails in flight at once per runner, to stay near the SES send rate.
const SEND_CONCURRENCY = Number(Deno.env.get('SCHEDULE_SEND_CONCURRENCY')) || 5;
const MAX_JOBS_ENQUEUED_PER_TICK = 5;

export interface ScheduledJob {
  id: string;
  kind: 'statement' | 'fund_performance';
  recipient_type: 'single_email' | 'csv_list' | 'all_aum' | 'active_aum' | 'active_aum_verified' | 'all_registered';
  recipient_email: string | null;
  recipient_list: string[] | null;
  send_portfolio: boolean;
  send_statement: boolean;
  fund_filter: FundFilter | null;
  subject: string | null;
  body: string | null;
  frequency: 'daily' | 'weekly' | 'monthly_last_day' | 'monthly_day' | 'once' | 'on_date';
  day_of_week: number | null;
  day_of_month: number | null;
  run_time: string;
  end_date: string | null;
  portfolio_basis: 'live' | 'prev_month_end';
  statement_period: 'prev_month' | 'current_month';
  run_date: string | null;
  statement_month: string | null; // 'once' sends from Batch send; null = previous month
  nav_as_of: string | null;       // 'once' fund performance sends; null = latest NAV
  status: 'active' | 'paused' | 'ended';
  next_run_at: string | null;
  last_run_at: string | null;
  run_count: number;
  created_by_user_id: string | null;
  created_by_username: string | null;
  confirmation_email: string;
  created_at: string;
}

// deno-lint-ignore no-explicit-any
async function rest(path: string, opts: RequestInit = {}): Promise<any> {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...opts,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase REST ${opts.method || 'GET'} ${path} failed: ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

function sha256Hex(v: string): string { return crypto.createHash('sha256').update(v).digest('hex'); }
function genOtpCode(): string { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }

// Next-run computation (Asia/Jakarta wall-clock, UTC+7 fixed, no DST)
interface NextRunSpec { frequency: string; run_date?: string | null; day_of_week?: number | null; day_of_month?: number | null; run_time?: string | null }

function parseRunTime(runTime?: string | null) {
  const [h, m] = String(runTime || '08:00').split(':').map(Number);
  return { h: Math.max(0, Math.min(23, h || 0)), m: Math.max(0, Math.min(59, m || 0)) };
}

export function computeNextRun(job: NextRunSpec, from: Date = new Date()): Date {
  const { h, m } = parseRunTime(job.run_time);
  const toJkt = (d: Date) => new Date(d.getTime() + JAKARTA_OFFSET_MIN * 60000);
  const toUtc = (jktDate: Date) => new Date(jktDate.getTime() - JAKARTA_OFFSET_MIN * 60000);
  const fromJkt = toJkt(from);
  const atTime = (y: number, mo: number, d: number) => new Date(Date.UTC(y, mo, d, h, m, 0, 0));

  if (job.frequency === 'once') return from; // a group send from Batch send: due now

  if (job.frequency === 'on_date') {
    const [y, mo, d] = String(job.run_date).split('-').map(Number);
    return toUtc(atTime(y, mo - 1, d));
  }

  if (job.frequency === 'daily') {
    let next = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), fromJkt.getUTCDate());
    if (toUtc(next) <= from) next = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), fromJkt.getUTCDate() + 1);
    return toUtc(next);
  }

  if (job.frequency === 'weekly') {
    const targetDow = Number(job.day_of_week) || 0;
    const base = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), fromJkt.getUTCDate());
    const diff = (targetDow - base.getUTCDay() + 7) % 7;
    let next = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), fromJkt.getUTCDate() + diff);
    if (toUtc(next) <= from) next = atTime(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate() + 7);
    return toUtc(next);
  }

  if (job.frequency === 'monthly_last_day') {
    const lastDayOf = (y: number, mo: number) => new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
    let next = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), lastDayOf(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth()));
    if (toUtc(next) <= from) {
      const y = fromJkt.getUTCFullYear(), mo = fromJkt.getUTCMonth() + 1;
      next = atTime(y, mo, lastDayOf(y, mo));
    }
    return toUtc(next);
  }

  if (job.frequency === 'monthly_day') {
    const targetDom = Math.max(1, Math.min(31, Number(job.day_of_month) || 1));
    const dayInMonth = (y: number, mo: number) => Math.min(targetDom, new Date(Date.UTC(y, mo + 1, 0)).getUTCDate());
    let next = atTime(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth(), dayInMonth(fromJkt.getUTCFullYear(), fromJkt.getUTCMonth()));
    if (toUtc(next) <= from) {
      const y = fromJkt.getUTCFullYear(), mo = fromJkt.getUTCMonth() + 1;
      next = atTime(y, mo, dayInMonth(y, mo));
    }
    return toUtc(next);
  }

  throw new Error(`Unknown frequency: ${job.frequency}`);
}

// Recipient resolution
export interface RecipientSpec {
  kind: string;
  recipientType: string;
  recipientEmail?: string;
  recipientList?: string[];
}
interface Recipient { email: string; userId: string | null; sid: string | null }

export async function resolveRecipients({ kind, recipientType, recipientEmail, recipientList }: RecipientSpec): Promise<Recipient[]> {
  const pool = new Map([['all_aum', Q.allInvestorsWithAum], ['active_aum', Q.allActiveFundInvestors], ['active_aum_verified', Q.verifiedActiveFundInvestors], ['all_registered', Q.allRegisteredUsersWithEmail]]).get(recipientType);
  if (pool) {
    const q = pool();
    const rows = await runQuery(q.sql, q.params);
    return rows
      .map((r) => ({ email: val(r.email) as string, userId: r.user_id as string, sid: val(r.sid) as string }))
      .filter((r) => r.email);
  }

  const raw = recipientType === 'single_email' ? [recipientEmail] : (recipientList || []);
  const idList = [...new Set(raw.map((s) => String(s || '').trim()).filter(Boolean))];
  if (!idList.length) return [];

  if (kind === 'fund_performance') {
    return idList.filter((e) => EMAIL_RE.test(e)).map((email) => ({ email, userId: null, sid: null }));
  }

  const q = Q.usersByIdentifiers(idList);
  const matches = await runQuery(q.sql, q.params);
  return matches
    .map((m) => ({ email: val(m.email) as string, userId: m.user_id as string, sid: val(m.sid) as string }))
    .filter((r) => r.email);
}

// Exclusion (opt-out) list
// dashboard_send_exclusions (migration 20261013160000): skipped by schedules,
// group sends and batch sends. An entry matches on what was typed and on the
// SID / email BigQuery returned for it, so one added by SID also catches that
// investor's email on a fund performance list. All lowercased.
export interface Exclusion {
  id: string; identifier: string; sid: string | null; email: string | null; name: string | null;
  scope: 'all' | 'statement' | 'fund_performance'; reason: string | null;
  created_by_username: string | null; created_at: string;
}

export function listExclusions(): Promise<Exclusion[]> {
  return rest('/dashboard_send_exclusions?select=*&order=created_at.desc');
}

// Every excluded email/SID that applies to sends of this kind.
export async function exclusionSet(kind: string): Promise<Set<string>> {
  const scope = kind === 'fund_performance' ? 'fund_performance' : 'statement';
  const rows: Exclusion[] = await rest(`/dashboard_send_exclusions?scope=in.(all,${scope})&select=identifier,sid,email`);
  const set = new Set<string>();
  for (const r of rows) for (const v of [r.identifier, r.sid, r.email]) if (v) set.add(v.toLowerCase());
  return set;
}

export function isExcluded(set: Set<string>, r: { email?: unknown; sid?: unknown }): boolean {
  return set.has(String(r.email || '').toLowerCase()) || set.has(String(r.sid || '').toLowerCase());
}

// What to store for each typed email/SID: the investor BigQuery finds for it,
// or the bare email for someone who is not an investor. A SID nobody has is
// returned in `invalid` instead.
export async function exclusionEntries(identifiers: string[]) {
  const ids = [...new Set(identifiers.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
  const u = Q.usersByIdentifiers(ids);
  const users = ids.length ? await runQuery(u.sql, u.params, { redact: false }) : [];
  const c = Q.userContactBatch(users.map((x) => x.user_id as string));
  const contacts = users.length ? await runQuery(c.sql, c.params, { redact: false }) : [];
  const nameOf = new Map(contacts.map((r) => [r.user_id, val(r.name as string | undefined)]));
  const entries: { identifier: string; sid: string | null; email: string | null; name: string | null }[] = [];
  const invalid: string[] = [];
  for (const id of ids) {
    const m = users.find((x) => String(val(x.sid as string) || '').toLowerCase() === id || String(val(x.email as string) || '').toLowerCase() === id);
    if (m) {
      const email = val(m.email as string);
      entries.push({ identifier: id, sid: (val(m.sid as string) as string) || null, email: email ? String(email).toLowerCase() : null, name: (nameOf.get(m.user_id) as string) || null });
    } else if (EMAIL_RE.test(id)) entries.push({ identifier: id, sid: null, email: id, name: null });
    else invalid.push(id);
  }
  return { entries, invalid };
}

export function addExclusions(
  entries: { identifier: string; sid: string | null; email: string | null; name: string | null }[],
  scope: string, reason: string | null, username: string | null,
): Promise<Exclusion[]> {
  // Adding someone again updates their scope and reason instead of failing.
  return rest('/dashboard_send_exclusions?on_conflict=identifier', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(entries.map((e) => ({ ...e, scope, reason, created_by_username: username }))),
  });
}

export async function removeExclusion(id: string): Promise<Exclusion | null> {
  const rows = await rest(`/dashboard_send_exclusions?id=eq.${encodeURIComponent(id)}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
  return rows?.[0] || null;
}

// Recipients minus the exclusion list for this kind; `excluded` = how many it dropped.
export async function resolveSendable(spec: RecipientSpec): Promise<{ recipients: Recipient[]; excluded: number }> {
  const [all, ex] = await Promise.all([resolveRecipients(spec), exclusionSet(spec.kind)]);
  const recipients = all.filter((r) => !isExcluded(ex, r));
  return { recipients, excluded: all.length - recipients.length };
}

export async function previewRecipientCount(spec: RecipientSpec): Promise<{ count: number; excluded: number }> {
  const { recipients, excluded } = await resolveSendable(spec);
  return { count: recipients.length, excluded };
}

// OTP-gated schedule creation
// deno-lint-ignore no-explicit-any
export async function requestOtp(payload: any): Promise<string> {
  if (!payload.confirmationEmail || !EMAIL_RE.test(payload.confirmationEmail)) {
    throw userError('A valid confirmation email is required.');
  }
  validateSchedule(payload);
  const code = genOtpCode();
  const [row] = await rest('/dashboard_schedule_otps', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      confirmation_email: payload.confirmationEmail,
      code_hash: sha256Hex(code),
      payload,
      created_by_user_id: payload.userId || null,
      created_by_username: payload.username || null,
      expires_at: new Date(Date.now() + OTP_TTL_MS).toISOString(),
    }),
  });
  await Mail.sendScheduleOtpEmail({ to: payload.confirmationEmail, code, kind: payload.kind, sentBy: payload.username });
  return row.id;
}

export async function confirmOtp(otpId: string, code: string): Promise<ScheduledJob> {
  const rows = await rest(`/dashboard_schedule_otps?id=eq.${otpId}&select=*`);
  const otp = rows[0];
  if (!otp) throw userError('Confirmation code not found or already used.');
  if (new Date(otp.expires_at) < new Date()) {
    await rest(`/dashboard_schedule_otps?id=eq.${otpId}`, { method: 'DELETE' });
    throw userError('Confirmation code expired, request a new one.');
  }
  if (sha256Hex(String(code || '').trim()) !== otp.code_hash) {
    // shortcut: counter lives in payload._attempts (no migration), racy under parallel guesses; move to a column if abuse shows up
    const attempts = (otp.payload._attempts || 0) + 1;
    if (attempts >= MAX_OTP_ATTEMPTS) {
      await rest(`/dashboard_schedule_otps?id=eq.${otpId}`, { method: 'DELETE' });
      throw userError('Too many incorrect codes, request a new one.');
    }
    await rest(`/dashboard_schedule_otps?id=eq.${otpId}`, { method: 'PATCH', body: JSON.stringify({ payload: { ...otp.payload, _attempts: attempts } }) });
    throw userError('Incorrect confirmation code.');
  }

  const p = otp.payload;
  const seed: NextRunSpec = { frequency: p.frequency, day_of_week: p.dayOfWeek, day_of_month: p.dayOfMonth, run_time: p.runTime, run_date: p.runDate };
  const nextRun = computeNextRun(seed, new Date());
  // If the first computed occurrence already falls after end_date, the
  // schedule would never send anything — create it already ended instead of
  // showing an Active row with a phantom Next run past its own Ends date.
  const alreadyEnded = p.endDate && jktDateStr(nextRun) > p.endDate;
  const [job] = await rest('/dashboard_scheduled_jobs', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      kind: p.kind,
      recipient_type: p.recipientType,
      recipient_email: p.recipientEmail || null,
      recipient_list: p.recipientList && p.recipientList.length ? p.recipientList : null,
      send_portfolio: !!p.sendPortfolio,
      send_statement: !!p.sendStatement,
      fund_filter: p.fundFilter || null, // kind = 'fund_performance'; null = all funds
      statement_month: p.statementMonth || null,
      nav_as_of: p.navAsOf || null,
      portfolio_basis: p.portfolioBasis || 'live',
      statement_period: p.statementPeriod || 'prev_month',
      run_date: p.runDate || null,
      subject: p.subject || null,
      body: p.body || null,
      frequency: p.frequency,
      day_of_week: p.dayOfWeek ?? null,
      day_of_month: p.dayOfMonth ?? null,
      run_time: p.runTime || '08:00',
      end_date: p.endDate || null,
      status: alreadyEnded ? 'ended' : 'active',
      next_run_at: alreadyEnded ? null : nextRun.toISOString(),
      created_by_user_id: p.userId || null,
      created_by_username: p.username || null,
      confirmation_email: p.confirmationEmail,
    }),
  });
  await rest(`/dashboard_schedule_otps?id=eq.${otpId}`, { method: 'DELETE' });
  return job;
}

// CRUD used by the UI
// Each job carries its email counts (sent / waiting / failed) for the table.
export async function listJobs(kind: string): Promise<ScheduledJob[]> {
  const jobs: ScheduledJob[] = await rest(`/dashboard_scheduled_jobs?kind=eq.${kind}&select=*&order=created_at.desc`);
  if (!jobs.length) return jobs;
  const progress = await rest(`/dashboard_schedule_progress?job_id=in.(${jobs.map((j) => j.id).join(',')})&select=*`);
  // deno-lint-ignore no-explicit-any
  const byJob = new Map(progress.map((p: any) => [p.job_id, p]));
  return jobs.map((j) => ({ ...j, progress: byJob.get(j.id) || null }));
}

export async function getJob(id: string): Promise<ScheduledJob | null> {
  const rows = await rest(`/dashboard_scheduled_jobs?id=eq.${id}&select=*`);
  return rows[0] || null;
}

// Every (job, recipient) row ever queued for this job, most recent first —
// the per-recipient breakdown behind the schedule detail view.
// deno-lint-ignore no-explicit-any
export function listQueue(jobId: string): Promise<any[]> {
  return rest(`/dashboard_schedule_queue?job_id=eq.${jobId}&select=*&order=created_at.desc`);
}

// Resume = paused -> active, then run this one job's tick right away instead
// of waiting for the next cron ping (GitHub's schedule fires hours apart). A
// run missed while paused goes out once now, and next_run_at moves to the next
// future occurrence (or the job ends, if that falls past its end date). Only
// paused jobs flip: an ended job has no next run left to resume.
export async function resumeJob(id: string): Promise<ScheduledJob | null> {
  const resumed = await rest(`/dashboard_scheduled_jobs?id=eq.${id}&status=eq.paused`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ status: 'active' }),
  });
  if (resumed.length) await runDueJobs(id);
  return getJob(id);
}

export async function setJobStatus(id: string, status: string): Promise<ScheduledJob> {
  const rows = await rest(`/dashboard_scheduled_jobs?id=eq.${id}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({ status }),
  });
  return rows[0];
}

export async function deleteJob(id: string): Promise<void> {
  await rest(`/dashboard_schedule_queue?job_id=eq.${id}`, { method: 'DELETE' });
  await rest(`/dashboard_scheduled_jobs?id=eq.${id}`, { method: 'DELETE' });
}

// Execution: called by POST /api/cron/run-due-schedules
// Inserts the queue rows for recipients already resolved by runDueJobs.
async function enqueueJob(job: ScheduledJob, recipients: Recipient[]): Promise<number> {
  const toInsert = recipients.map((r) => ({
    job_id: job.id, recipient_email: r.email, recipient_user_id: r.userId, recipient_sid: r.sid,
  }));
  const CHUNK = 500;
  for (let i = 0; i < toInsert.length; i += CHUNK) {
    await rest('/dashboard_schedule_queue', { method: 'POST', body: JSON.stringify(toInsert.slice(i, i + CHUNK)) });
  }
  return toInsert.length;
}

async function markQueueRow(id: string, status: string, error?: string): Promise<void> {
  await rest(`/dashboard_schedule_queue?id=eq.${id}`, {
    method: 'PATCH',
    body: JSON.stringify({ status, error: error || null, processed_at: new Date().toISOString() }),
  });
}

// Runs fn over items with at most `limit` in flight.
async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

// SES rejects a burst over the account's send rate (or past its daily quota)
// with a throttling error; those rows go back to the queue, nothing was sent.
const MAX_RETRIES = 3;
const THROTTLED_RE = /throttl|rate exceeded|quota exceeded|\b454\b/i;

// One runner's share of the queue: claims a chunk of one job's rows
// (dashboard_claim_queue, so parallel runners never get the same row),
// fetches what the chunk needs in one go, then sends SEND_CONCURRENCY at a time.
async function drainChunk(): Promise<{ sent: number; failed: number }> {
  // deno-lint-ignore no-explicit-any
  let rows: any[] = await rest('/rpc/dashboard_claim_queue', {
    method: 'POST',
    body: JSON.stringify({ p_statement_limit: DRAIN_LIMIT.statement, p_fund_limit: DRAIN_LIMIT.fund_performance }),
  });
  if (!rows?.length) return { sent: 0, failed: 0 };
  const job = await getJob(rows[0].job_id);
  if (!job) return { sent: 0, failed: 0 }; // deleted meanwhile; its queue rows went with it

  // Excluded after these rows were queued (a long group send): skip, don't send.
  const ex = await exclusionSet(job.kind);
  const skipped = rows.filter((r) => isExcluded(ex, { email: r.recipient_email, sid: r.recipient_sid }));
  await Promise.all(skipped.map((r) => markQueueRow(r.id, 'skipped', 'On the exclusion list')));
  rows = rows.filter((r) => !skipped.includes(r));
  if (!rows.length) return { sent: 0, failed: 0 };

  const sentBy = job.created_by_username || 'schedule';
  const source = job.frequency === 'once' ? 'batch' : 'schedule';
  const label = job.frequency === 'once' ? 'Group send' : `Scheduled ${job.frequency}`;
  const senderEmail = job.kind === 'statement'
    ? (Deno.env.get('SMTP_FROM_STATEMENT') || 'estatement@sayakaya.id')
    : (Deno.env.get('SMTP_FROM_FUND_PERFORMANCE') || 'hi@sayakaya.id');

  // deno-lint-ignore no-explicit-any
  let send: (row: any) => Promise<void>;
  try {
    if (job.kind === 'fund_performance') {
      const asOf = job.nav_as_of || undefined;
      const pdf = await buildFundPerformancePdf({ asOf, fundFilter: job.fund_filter, username: sentBy });
      send = async (row) => {
        await Mail.sendStatementEmail({
          to: row.recipient_email, subject: job.subject ?? undefined, body: job.body ?? undefined,
          attachments: [{ filename: `Reksa_Dana_Update${asOf ? `_${asOf}` : ''}.pdf`, content: pdf }],
          from: senderEmail,
          log: {
            category: 'fund_performance', source, sentBy: job.created_by_username, jobId: job.id,
            description: `${label} Reksa Dana Update PDF${asOf ? ` as of ${asOf}` : ''} (${fundScopeLabel(job.fund_filter)})`,
          },
        });
        await logEvent(job.created_by_user_id, sentBy, 'email_fund_performance',
          `${label.toLowerCase()} fund-performance (${fundScopeLabel(job.fund_filter)}) to ${row.recipient_email}`);
      };
    } else {
      // Recurring sends cover the month before the queue rows were created, so a
      // pause/resume or a slow drain across midnight keeps the run's month.
      const queuedAt = rows[0]?.created_at ? new Date(rows[0].created_at as string) : new Date();
      const statementMonth = job.statement_month
        || (job.statement_period === 'current_month' ? wibMonthYYYYMM(queuedAt) : previousMonthYYYYMM(queuedAt));
      // 'prev_month_end': holdings at last month's end, one query per investor (attachments fetch it); 'live': one batch query.
      const portfolioDate = job.portfolio_basis === 'prev_month_end' ? wibPrevMonthEnd(queuedAt) : undefined;
      const { from, to } = statementMonthRange(statementMonth);
      const ids = rows.map((r) => r.recipient_user_id as string);
      const c = Q.userContactBatch(ids);
      const h = Q.userHoldingsBatch(ids);
      const t = Q.userTransactionsBatch(ids, from, to);
      const [contacts, holdings, transactions] = await Promise.all([
        runQuery(c.sql, c.params, { redact: false }),
        job.send_portfolio && !portfolioDate ? runQuery(h.sql, h.params) : [],
        job.send_statement ? runQuery(t.sql, t.params) : [],
      ]);
      const byUser = (list: Record<string, unknown>[]) => {
        const m = new Map<string, Record<string, unknown>[]>();
        for (const r of list) {
          const k = r.user_id as string;
          if (!m.has(k)) m.set(k, []);
          m.get(k)!.push(r);
        }
        return m;
      };
      const contactOf = new Map(contacts.map((r) => [r.user_id as string, r]));
      const holdingsOf = byUser(holdings);
      const txOf = byUser(transactions);
      const docs = statementDocsLabel({ sendPortfolio: job.send_portfolio, portfolioDate, sendStatement: job.send_statement, statementMonth });
      const sentDesc = [job.send_portfolio && 'portfolio', job.send_statement && 'tx-statement'].filter(Boolean).join('+');
      // {{month}} in the subject/body becomes e.g. "September 2026"
      const [y, m] = statementMonth.split('-').map(Number);
      const monthLabel = new Date(Date.UTC(y, m - 1, 1)).toLocaleString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });
      // Blank subject: name the statement's month, not the month of the send (defaultSubject).
      // {{date}}: the portfolio's date (end of last month, or the day of the send for live holdings).
      const dateLabel = new Date((portfolioDate || new Date(queuedAt.getTime() + 7 * 3600e3).toISOString().slice(0, 10)) + 'T00:00:00Z').toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
      const fill = (x: string | undefined) => x?.replaceAll('{{month}}', monthLabel).replaceAll('{{date}}', dateLabel);
      const subject = fill(job.subject || `Laporan Sayakaya, ${monthLabel}`);
      const body = fill(job.body ?? undefined);
      send = async (row) => {
        const userId = row.recipient_user_id as string;
        const contact = contactOf.get(userId);
        if (!contact?.email) throw new Error('no email on file');
        const attachments = await buildStatementAttachments({
          userId, sid: row.recipient_sid, contact,
          sendPortfolio: job.send_portfolio, sendStatement: job.send_statement, statementMonth,
          holdings: portfolioDate ? undefined : holdingsOf.get(userId) || [], portfolioDate, transactions: txOf.get(userId) || [],
          username: sentBy,
        });
        const name = val(contact.name as string | undefined) || row.recipient_sid;
        await Mail.sendStatementEmail({
          to: contact.email as string, subject, body,
          name: contact.name as string | undefined, attachments, from: senderEmail,
          log: {
            category: 'statement', source, sentBy: job.created_by_username, jobId: job.id,
            userId, sid: row.recipient_sid, description: `${label} ${docs} for ${name}`,
          },
        });
        await logEvent(job.created_by_user_id, sentBy, 'email_pdf',
          `${label.toLowerCase()} send-statement (${sentDesc}) to ${name} (SID ${row.recipient_sid}, ${contact.email})`);
      };
    }
  } catch (e) {
    // Nothing went out: the chunk's shared data (PDF, BigQuery rows) failed.
    // A transient error (timeout, 5xx, BigQuery rate limit) puts the rows back
    // for up to MAX_RETRIES more tries; anything else fails them for good.
    const msg = (e as Error).message;
    const transient = /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|\b5\d\d\b|rateLimit|backendError|internalError/i.test(msg);
    let failed = 0;
    await Promise.all(rows.map((row) => {
      const attempt = Number((/^retry (\d+):/.exec((row.error as string) || '') || [])[1] || 0) + 1;
      if (transient && attempt <= MAX_RETRIES) return markQueueRow(row.id, 'pending', `retry ${attempt}: ${msg}`);
      failed++;
      return markQueueRow(row.id, 'failed', msg);
    }));
    return { sent: 0, failed };
  }

  let sent = 0, failed = 0;
  await mapLimit(rows, SEND_CONCURRENCY, async (row) => {
    try {
      await send(row);
      await markQueueRow(row.id, 'sent');
      sent++;
    } catch (e) {
      const msg = (e as Error).message;
      if (THROTTLED_RE.test(msg)) {
        await markQueueRow(row.id, 'pending');
      } else {
        await markQueueRow(row.id, 'failed', msg);
        failed++;
      }
    }
  });
  return { sent, failed };
}

// jobId (optional): limit the tick to one job — used by resumeJob().
export async function runDueJobs(jobId?: string): Promise<{ jobsClaimed: number; recipientsEnqueued: number; sent: number; failed: number }> {
  const nowIso = new Date().toISOString();
  const only = jobId ? `&id=eq.${jobId}` : '';
  const due: ScheduledJob[] = await rest(`/dashboard_scheduled_jobs?status=eq.active&next_run_at=lte.${nowIso}${only}&select=*&order=next_run_at.asc&limit=${MAX_JOBS_ENQUEUED_PER_TICK}`);

  let enqueued = 0;
  for (const job of due) {
    // end_date is inclusive — a due occurrence dated after it (WIB) means the
    // schedule has run its course; stop it instead of enqueueing/re-arming.
    if (job.end_date && jktDateStr(new Date(job.next_run_at || '')) > job.end_date) {
      await rest(`/dashboard_scheduled_jobs?id=eq.${job.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'ended' }) });
      continue;
    }
    const nextRun = computeNextRun(job, new Date());
    // Today's occurrence is due and within end_date, so it still runs — but
    // if the *next* occurrence would fall after end_date, this is the last
    // run: end the job now instead of advancing next_run_at into the future,
    // so the table doesn't show a "Next run" for a schedule that's done.
    const isLastRun = job.frequency === 'once' || job.frequency === 'on_date' || (job.end_date && jktDateStr(nextRun) > job.end_date);
    // Resolve recipients first: if that fails the job stays due and nothing changed.
    let recipients;
    try {
      ({ recipients } = await resolveSendable({
        kind: job.kind, recipientType: job.recipient_type,
        recipientEmail: job.recipient_email || undefined, recipientList: job.recipient_list || undefined,
      }));
    } catch (e) {
      console.error(`[runDueJobs] resolveSendable failed for job ${job.id}:`, (e as Error).message);
      continue;
    }
    const claimed = await rest(
      `/dashboard_scheduled_jobs?id=eq.${job.id}&next_run_at=eq.${encodeURIComponent(job.next_run_at || '')}`,
      {
        method: 'PATCH',
        headers: { Prefer: 'return=representation' },
        body: JSON.stringify({
          next_run_at: isLastRun ? null : nextRun.toISOString(),
          last_run_at: nowIso,
          run_count: (job.run_count || 0) + 1,
          ...(isLastRun ? { status: 'ended' } : {}),
        }),
      },
    );
    if (!claimed || !claimed.length) continue;
    // Insert failed half-way: drop this run's rows and re-arm the job, so the
    // next tick redoes the run instead of losing the month.
    try {
      enqueued += await enqueueJob(job, recipients);
    } catch (e) {
      console.error(`[runDueJobs] enqueueJob failed for job ${job.id}, rolling back claim:`, (e as Error).message);
      await rest(`/dashboard_schedule_queue?job_id=eq.${job.id}&status=eq.pending&created_at=gte.${encodeURIComponent(new Date(Date.parse(nowIso) - 60000).toISOString())}`, { method: 'DELETE' });
      await rest(`/dashboard_scheduled_jobs?id=eq.${job.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ next_run_at: job.next_run_at, last_run_at: job.last_run_at || null, run_count: job.run_count || 0, status: job.status }),
      });
    }
  }

  // Ended jobs still drain (a job's last run flips it to ended at claim time,
  // above); paused jobs wait (dashboard_claim_queue skips them).
  const { sent, failed } = await drainChunk();
  return { jobsClaimed: due.length, recipientsEnqueued: enqueued, sent, failed };
}
