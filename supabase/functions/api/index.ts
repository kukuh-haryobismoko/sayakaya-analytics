// Ported from server/app.js. Supabase Edge Functions don't run Express, so
// the routing itself is re-architected around Deno.serve() + URLPattern —
// every individual route's logic (query building, response shape, error
// handling) is otherwise unchanged from server/app.js.
import { runQuery, dryRun, validateAdHoc, capRows, PROJECT_ID, MAX_BYTES_BILLED, bqLabels } from './bigquery.ts';
import * as Q from './queries.ts';
import { toCsv, toTxt, toXlsxBuffer, toXlsxMultiSheet } from './export.ts';
import { ask, askEnabled, TABLES, suggestChart, explainResult } from './ask.ts';
import * as Insights from './insights.ts';
import * as EX from './explore.ts';
import * as ML from './ml.ts';
import * as MLTrain from './ml-train.ts';
import { convertHoldings, type Fx, portfolioReport, portfolioReportBatch, fundPerformanceReport, usersTransactionsReport, sptReport, val } from './pdf.ts';
import { portfolioReport as sheetPortfolioReport } from './sheets.ts';
import * as A from './auth.ts';
import * as Mail from './mail.ts';
import * as Sched from './schedules.ts';
import {
  pivotPerformanceByType, normalizeFundFilter, fundScopeLabel, statementDocsLabel, buildFundPerformancePdf, buildStatementAttachments, aggregateBulkHoldings, previousMonthYYYYMM,
  sortExportRows,
} from './report-helpers.ts';
import * as EmailLog from './email-log.ts';

// Every export `source` maps to exactly one tab — mirrors server/app.js.
const EXPORT_SOURCE_TAB: Record<string, string> = {
  sql: 'sql',
  ask_result: 'ask',
  growth_top_funds: 'growth',
  transactions: 'remisier-tx',
  churn_risk: 'predict',
  aum_history: 'aum',
  revenue_trend: 'revenue-trend',
  revenue_trend_drill: 'revenue-trend',
  product_performance: 'performance',
  product_performance_detail: 'performance',
  portfolio_full: 'portfolio',
  portfolio_explorer_full: 'portfolio-explorer',
  portfolio_fix_full: 'portfolio-fix',
  portfolio_tx_full: 'portfolio-tx',
  portfolio_sinvest_full: 'portfolio-sinvest',
  explore: 'explorer',
  campaigns_performance: 'growth',
  switching_pairs: 'growth',
  referrals_top: 'growth',
  reconciliation: 'reconciliation',
  revenue_detail: 'revenue',
  revenue_summary: 'revenue',
  revenue_v2_detail: 'revenue2',
  revenue_v2_summary: 'revenue2',
  user_lifetime_users: 'user-lifetime',
  user_lifetime_detail: 'user-lifetime',
  user_lifetime_summary: 'user-lifetime',
  campaign_revenue_detail: 'campaign-revenue',
  campaign_revenue_campaigns: 'campaign-revenue',
  campaign_revenue_summary: 'campaign-revenue',
  remisier_revenue_detail: 'remisier',
  remisier_revenue_summary: 'remisier',
  remisier_revenue_pwc_detail: 'remisier-pwc',
  remisier_revenue_pwc_summary: 'remisier-pwc',
  remisier_transactions: 'remisier-tx',
  sinvest_transactions: 'sinvest-tx',
  users_transactions: 'users-tx',
  top_investors: 'top-investors',
  aum_history_drill: 'aum',
  hnwi_total: 'hnwi',
  hnwi_by_fund: 'hnwi',
  dormant_conversion_summary: 'dormant',
  dormant_repeat_buyers: 'dormant',
  dormant_time_to_convert: 'dormant',
  kalcer_ambassador_summary: 'kalcer',
  kalcer_referral_detail: 'kalcer',
  push_by_campaign: 'push',
  push_by_platform: 'push',
  marketing_funnel: 'marketing',
  app_crash_issues: 'app-health',
  app_perf_traces: 'app-health',
  referral_program_detail: 'referral-program',
  referral_program_alt_detail: 'referral-program-alt',
  referral_program_invited: 'referral-program',
  referral_program_alt_invited: 'referral-program-alt',
  event_code_transactions: 'event-code',
  mis_daily: 'mis-report',
  mis_weekly: 'mis-report',
  mis_monthly: 'mis-report',
};

// Splits flat detail rows into one worksheet per distinct value of keyField —
// used for the revenue exports' "one sheet per fund/MI" option.
function splitRowsBySheet(rows: Record<string, unknown>[], keyField: string) {
  const groups: Record<string, Record<string, unknown>[]> = {};
  for (const r of rows) {
    const key = (r[keyField] as string) || '(none)';
    (groups[key] = groups[key] || []).push(r);
  }
  return Object.keys(groups).sort().map((name) => ({ name, rows: groups[name] }));
}

// Friendly column names for the "Portfolio" sheet in the combined export.
// USD/IDR for the portfolio exports: T-1 rate (day before the portfolio date: `date`, default yesterday), forward-filled.
async function fxInfo(date?: string): Promise<Fx | null> {
  const d = date || new Date(Date.now() - 864e5).toLocaleDateString('sv', { timeZone: 'Asia/Jakarta' }); // live = yesterday's portfolio
  const [r] = await runQuery('SELECT rate, rate_date FROM `sayakaya.main.fx_rates` WHERE rate_date <= DATE_SUB(CAST(@d AS DATE), INTERVAL 1 DAY) ORDER BY rate_date DESC LIMIT 1', { d });
  return r ? { rate: Number(r.rate), date: String(val(r.rate_date)) } : null;
}

function portfolioSheetRows(rows: Record<string, unknown>[], mode?: string, fx?: Fx | null) {
  return convertHoldings(rows, mode, fx?.rate).map((h) => ({
    Fund: h.fund, Type: h.fund_type,
    'Unit Balance': h.unit, 'Average NAV': h.avg_buy_price, 'Close NAV': h.nav,
    'Fund Value': h.fund_value, 'Market Value': h.value,
    'Unrealized Gain/Loss': h.gain_loss, '%': h.gain_pct, Opened: h.opened_at,
    Currency: h.displayCcy,
  }));
}

// Referral program eligibility
// Ported from server/app.js — turns Q.referralProgramDetail()'s raw holding
// numbers into the T&C's verdict. Precedence: any hard-fail (KYC, redeemed,
// no snapshot ever found) wins over "still pending" over "eligible" — a row
// never both.
const REFERRAL_HOLD_DAYS = 30;
const REFERRAL_SNAPSHOT_LAG_DAYS = 7; // observed lag from tx_date to first portfolio_fix snapshot ranges 1-7 days (weekends/custodian delay); give it slack before assuming "never snapshotted" means fully redeemed.
function computeReferralEligibility(rows: Record<string, unknown>[]) {
  return rows.map((r) => {
    const reasons: string[] = [];
    let hardFail = false;
    let pending = false;
    if (val(r.invitee_verification) !== 'verified') { reasons.push('Invitee not KYC-verified'); hardFail = true; }
    if (val(r.inviter_verification) !== 'verified') { reasons.push('Inviter not KYC-verified'); hardFail = true; }

    const daysHeld = Number(val(r.days_held));
    const baseline = r.baseline_unit == null ? null : Number(val(r.baseline_unit));
    const minUnit = r.min_unit_in_window == null ? null : Number(val(r.min_unit_in_window));

    if (baseline == null) {
      if (daysHeld > REFERRAL_SNAPSHOT_LAG_DAYS) {
        reasons.push('No holding snapshot ever found, likely fully redeemed before the first daily snapshot (needs manual review)');
        hardFail = true;
      } else {
        reasons.push('Holding snapshot not available yet (portfolio_fix updates about a day behind)');
        pending = true;
      }
    } else if (minUnit! < baseline) {
      reasons.push('Redeemed/switched out during the 30-day hold');
      hardFail = true;
    } else if (daysHeld < REFERRAL_HOLD_DAYS) {
      reasons.push(`Holding period not yet complete (${daysHeld}/${REFERRAL_HOLD_DAYS} days)`);
      pending = true;
    }

    const status = hardFail ? 'Not eligible' : pending ? 'Pending' : 'Eligible';
    return { ...r, status, reason: reasons.join('; ') || null };
  });
}

// Response helpers
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type, authorization',
  // The export routes watermark the filename into Content-Disposition, which
  // browsers otherwise hide from cross-origin fetch() responses (this is the
  // cross-origin path — GitHub Pages calling this function).
  'access-control-expose-headers': 'Content-Disposition',
  // Every call carries an Authorization header, so the browser preflights it
  // with an OPTIONS request first, and each of those boots this function too
  // (~1s). Without max-age Chrome keeps a preflight for 5 seconds; 7200 is
  // Chrome's cap, so a repeat call to the same URL skips it for 2 hours.
  'access-control-max-age': '7200',
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, { status: res.status, headers });
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}

// Every exported file is remarked with the requesting user: appended to the
// filename, and (for xlsx) written into the file's own "last modified by"
// document property — mirrors server/app.js's filenameWithUser.
function filenameWithUser(name: string, username: string | null): string {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  return `${name}_${username}_${ts}`;
}

function csvResponse(rows: Record<string, unknown>[], name: string, username: string | null): Response {
  return new Response('﻿' + toCsv(rows), {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filenameWithUser(name, username)}.csv"`,
    },
  });
}

function txtResponse(rows: Record<string, unknown>[], name: string, username: string | null): Response {
  return new Response('﻿' + toTxt(rows, '|'), {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-disposition': `attachment; filename="${filenameWithUser(name, username)}.txt"`,
    },
  });
}

async function xlsxResponse(rows: Record<string, unknown>[], name: string, username: string | null, pctCols: string[] = []): Promise<Response> {
  const buf = await toXlsxBuffer(rows, name, pctCols, username);
  return new Response(buf, {
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="${filenameWithUser(name, username)}.xlsx"`,
    },
  });
}

async function xlsxMultiResponse(sheets: { name: string; rows: Record<string, unknown>[]; pctCols?: string[] }[], name: string, username: string | null): Promise<Response> {
  const buf = await toXlsxMultiSheet(sheets, username);
  return new Response(buf, {
    headers: {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="${filenameWithUser(name, username)}.xlsx"`,
    },
  });
}

// Tiny router
// The 4th arg is the authenticated user (null only for /api/health and
// /api/auth/login, the two routes that skip the auth check below) — handlers
// that don't need it can simply omit it from their signature.
type Handler = (req: Request, params: Record<string, string>, url: URL, user: A.DashboardUser | null) => Promise<Response> | Response;
interface Route { method: string; pattern: URLPattern; handler: Handler }
const routes: Route[] = [];
function on(method: string, pathname: string, handler: Handler) {
  routes.push({ method, pattern: new URLPattern({ pathname }), handler });
}

// Per-tab access control — superuser always passes; everyone else needs the
// tab in their allowed_tabs. Mirrors requireTab in server/app.js.
function requireTab(tab: string, handler: Handler): Handler {
  return (req, params, url, user) => {
    if (!A.userCan(user, tab)) return json({ error: `You do not have access to this section (${tab}).` }, 403);
    return handler(req, params, url, user);
  };
}
// A route two tabs both legitimately use (e.g. the shared investor search) —
// allowed if the caller has at least one of them.
function requireAnyTab(tabs: string[], handler: Handler): Handler {
  return (req, params, url, user) => {
    if (!tabs.some((t) => A.userCan(user, t))) return json({ error: 'You do not have access to this section.' }, 403);
    return handler(req, params, url, user);
  };
}
function requireSuperuser(handler: Handler): Handler {
  return (req, params, url, user) => {
    if (!user?.is_superuser) return json({ error: 'Superuser access required.' }, 403);
    return handler(req, params, url, user);
  };
}

function qp(url: URL, name: string): string | undefined {
  return url.searchParams.get(name) ?? undefined;
}
function qpAll(url: URL, name: string): string[] {
  return url.searchParams.getAll(name);
}
// Overview fund-filter dropdown: ?fundIds=1,2,3 -> ['1','2','3']. funds.id
// is a STRING column in BigQuery, so these stay strings (see queries.ts'
// normalizeFundIds). Same shape as the ?excludeFunds= parsing used by
// /api/funds/top below.
function parseFundIds(url: URL): string[] {
  const raw = qp(url, 'fundIds');
  return raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
}
// Overview user filter: ?userFilter=<JSON rules>, see queries.ts' normalizeUserFilter.
function parseUserFilter(url: URL): Q.UserFilterRule[] {
  return Q.normalizeUserFilter(qp(url, 'userFilter'));
}
async function bodyOf(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) || {};
  } catch {
    return {};
  }
}

// Health
// Pings BigQuery with a trivial query (no table scan, no cost) so the UI
// can show a live/down connection indicator instead of just "the API server
// itself responded".
on('GET', '/api/health', async () => {
  let bigquery = true, fx: unknown = null;
  try {
    [fx = null] = await Promise.race([
      runQuery('SELECT rate, rate_date FROM `sayakaya.main.fx_rates` ORDER BY rate_date DESC LIMIT 1'),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    ]);
  } catch {
    bigquery = false;
  }
  return json({ ok: true, project: PROJECT_ID, bigquery, fx, askEnabled: askEnabled() });
});

// Auth: login/logout/me
// Login is the one route not gated by the auth check below (it's how you get
// a token in the first place).
on('POST', '/api/auth/login', async (req) => {
  const body = await bodyOf(req);
  const username = body.username as string;
  const password = body.password as string;
  if (!username || !password) return json({ error: 'Username and password are required.' }, 400);
  if (A.tooManyAttempts(`login:${(req.headers.get('x-forwarded-for') || '').split(',')[0].trim()}:${String(username).toLowerCase()}`)) return json({ error: 'Too many attempts. Wait a minute and try again.' }, 429);
  const user = await A.findUserByIdentifier(username);
  if (!user || !A.verifyOrBurn(password, user && user.password_hash)) {
    await A.logEvent(user ? user.id : null, username, 'login_failure');
    return json({ error: 'Incorrect username/email or password.' }, 401);
  }
  const token = await A.createSession(user.id);
  await A.logEvent(user.id, user.username || user.email, 'login_success');
  return json({ token, user: A.publicUser(user) });
});

on('POST', '/api/auth/logout', async (req) => {
  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  await A.deleteSessionByToken(token);
  return json({ ok: true });
});

on('GET', '/api/auth/me', (_req, _params, _url, user) => json({ user: A.publicUser(user!) }));

// Admin: manage dashboard accounts (superuser only)
on('GET', '/api/admin/users', requireSuperuser(async () => {
  const rows = await A.listUsers();
  return json(rows.map((r) => A.publicUser({ ...r, password_hash: '' })));
}));

// Admin only supplies an email + access tabs — no password. The account is
// created inactive (no password_hash) and the user activates it themselves
// via an emailed link, reusing the same token mechanism as "forgot password"
// (A.createPasswordReset / Mail.sendInviteEmail), just with a longer TTL.
on('POST', '/api/admin/users', requireSuperuser(async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const username = body.username as string | undefined;
  const email = body.email as string;
  if (!email) return json({ error: 'Email is required.' }, 400);
  if (username) {
    const existingUsername = await A.findUserByUsername(username);
    if (existingUsername) return json({ error: 'That username is already taken.' }, 409);
  }
  const existingEmail = await A.findUserByEmail(email);
  if (existingEmail) return json({ error: 'That email is already in use.' }, 409);
  const created = await A.createUser({
    username: username || null,
    email,
    isSuperuser: !!body.isSuperuser,
    allowedTabs: (body.allowedTabs as string[]) || [],
  });
  const token = await A.createPasswordReset(created.id, A.INVITE_TTL_MS);
  const origin = A.linkOrigin(req.headers.get('origin'));
  await Mail.sendInviteEmail({ to: email, activateUrl: `${origin}/?reset=${token}`, sentBy: user!.username || user!.email });
  await A.logEvent(user!.id, user!.username, 'admin_user_create',
    `invited dashboard user "${username || email}"${body.isSuperuser ? ' (superuser)' : ''}`);
  return json(A.publicUser(created));
}));

on('PATCH', '/api/admin/users/:id', requireSuperuser(async (req, params, _url, user) => {
  const target = await A.findUserById(params.id);
  if (!target) return json({ error: 'User not found.' }, 404);
  const body = await bodyOf(req);
  // Lockout guard: refuse to demote the last remaining superuser.
  if (target.is_superuser && body.isSuperuser === false && (await A.countSuperusers()) <= 1) {
    return json({ error: 'Cannot remove the last remaining superuser.' }, 400);
  }
  const username = body.username as string | undefined;
  if (username) {
    const existingUsername = await A.findUserByUsername(username);
    if (existingUsername && existingUsername.id !== target.id) return json({ error: 'That username is already taken.' }, 409);
  }
  if (body.password && A.passwordProblem(body.password)) return json({ error: A.passwordProblem(body.password) }, 400);
  const updated = await A.updateUser(params.id, {
    password: body.password as string | undefined,
    email: body.email as string | undefined,
    username,
    isSuperuser: body.isSuperuser as boolean | undefined,
    allowedTabs: body.allowedTabs as string[] | undefined,
  });
  if (body.password) await A.deleteSessionsByUser(target.id);
  const changes: string[] = [];
  if (body.password) changes.push('password reset');
  if (body.isSuperuser !== undefined) changes.push(`superuser=${body.isSuperuser}`);
  if (body.allowedTabs !== undefined) changes.push(`tabs=[${((body.allowedTabs as string[]) || []).join(',')}]`);
  await A.logEvent(user!.id, user!.username, 'admin_user_update',
    `updated "${target.username || target.email}": ${changes.join(', ') || 'no changes'}`);
  return json(A.publicUser(updated));
}));

on('DELETE', '/api/admin/users/:id', requireSuperuser(async (_req, params, _url, user) => {
  const target = await A.findUserById(params.id);
  if (!target) return json({ error: 'User not found.' }, 404);
  if (target.is_superuser && (await A.countSuperusers()) <= 1) {
    return json({ error: 'Cannot delete the last remaining superuser.' }, 400);
  }
  await A.deleteUser(params.id);
  await A.logEvent(user!.id, user!.username, 'admin_user_delete', `deleted dashboard user "${target.username || target.email}"`);
  return json({ ok: true });
}));

on('GET', '/api/admin/audit-log', requireSuperuser(async (_req, _params, url) => {
  const rows = await A.listAuditLog({
    limit: Number(qp(url, 'limit')) || undefined,
    search: qp(url, 'search'),
    from: qp(url, 'from'),
    to: qp(url, 'to'),
    user: qp(url, 'user'),
  });
  return json(rows);
}));

// Custom email (superuser): mirrors server/app.js's /api/admin/custom-email.
on('POST', '/api/admin/custom-email', requireSuperuser(async (req, _params, _url, user) => {
  const { from, to, subject, body } = await bodyOf(req) as { from?: string; to?: unknown; subject?: string; body?: string };
  const addr = (x: string) => (/<([^<>]+)>\s*$/.exec(x) || [, x])[1]!.trim();
  const ok = (x: string) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x);
  const list = [...new Set((Array.isArray(to) ? to : []).map((x) => String(x).trim()).filter(Boolean))];
  if (!ok(addr(String(from || ''))) || !addr(String(from)).toLowerCase().endsWith('@sayakaya.id')) return json({ error: 'Sender must be an @sayakaya.id address, e.g. "Sayakaya <hi@sayakaya.id>".' }, 400);
  if (!list.length || list.length > 50 || !list.every(ok)) return json({ error: 'Give 1-50 valid recipient emails.' }, 400);
  if (!String(subject || '').trim() || !String(body || '').trim()) return json({ error: 'Subject and body are required.' }, 400);
  const username = user!.username || user!.email;
  const results = await Promise.allSettled(list.map((r) => Mail.sendStatementEmail({
    to: r, subject, body, attachments: [], from, plain: true,
    log: { category: 'other', source: 'manual', sentBy: username, userId: user!.id, description: 'Custom email' },
  })));
  const failed = list.filter((_, i) => results[i].status === 'rejected');
  await A.logEvent(user!.id, username, 'email_custom', `custom email from ${from} to ${list.length - failed.length} recipient(s)${failed.length ? `, ${failed.length} failed` : ''}`);
  return json({ sent: list.length - failed.length, failed });
}));

// Presentation decks (internal meetings)
// Mirrors server/app.js's PRESENTATIONS map/route: two independently
// grantable tabs ('presentation' for AI Taskforce decks, 'monthly-review' for
// the rest) rather than one, so an admin can hand out a login scoped to just
// one deck family. Fetched at request time from a private Supabase Storage
// bucket ('presentation-decks', service_role only — see the
// 20260909044217_presentation_decks_bucket.sql migration) rather than
// inlined as base64 in the function's source: that worked while there were
// one or two decks, but a third deck pushed the function's total bundle size
// past the Management API's function-deploy request size limit (413 request
// entity too large). Storage has no such ceiling.
const PRESENTATIONS_SUPABASE_URL = Deno.env.get('SUPABASE_URL') || '';
const PRESENTATIONS_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '';
const PRESENTATIONS: Record<string, { tab: string }> = {
  july: { tab: 'presentation' },
  december: { tab: 'presentation' },
  september: { tab: 'presentation' },
  november: { tab: 'presentation' },
  august: { tab: 'monthly-review' },
  'review-september': { tab: 'monthly-review' },
  'review-october': { tab: 'monthly-review' },
  'ua-2026-11': { tab: 'monthly-review' },
  'funnel-2026-12': { tab: 'monthly-review' },
};
// The daily refresh uploads later months as review-YYYY-MM.pdf; list them so the
// Monthly Review tab can grow a button without a code change.
const REVIEW_KEY = /^review-\d{4}-(0[1-9]|1[0-2])$/;
on('GET', '/api/presentations', async (_req, _params, _url, user) => {
  if (!A.userCan(user, 'monthly-review')) return json({ decks: [] });
  const res = await fetch(`${PRESENTATIONS_SUPABASE_URL}/storage/v1/object/list/presentation-decks`, {
    method: 'POST',
    headers: { apikey: PRESENTATIONS_SERVICE_ROLE_KEY, Authorization: `Bearer ${PRESENTATIONS_SERVICE_ROLE_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ prefix: '', limit: 200 }),
  });
  if (!res.ok) return json({ decks: [] });
  const files: { name: string }[] = await res.json();
  return json({ decks: files.map((f) => f.name.replace(/\.pdf$/, '')).filter((k) => REVIEW_KEY.test(k)).sort() });
});
on('GET', '/api/presentations/:month', async (_req, params, url, user) => {
  const deck = PRESENTATIONS[params.month] ?? (REVIEW_KEY.test(params.month) ? { tab: 'monthly-review' } : undefined);
  if (!deck) return json({ error: 'No deck for that month.' }, 404);
  if (!A.userCan(user, deck.tab)) return json({ error: `You do not have access to this section (${deck.tab}).` }, 403);
  // ?format=html: the animated deck, stored as <key>.html next to <key>.pdf; 404 = none, the client falls back to the PDF.
  const html = url.searchParams.get('format') === 'html';
  const res = await fetch(`${PRESENTATIONS_SUPABASE_URL}/storage/v1/object/presentation-decks/${params.month}.${html ? 'html' : 'pdf'}`, {
    headers: {
      apikey: PRESENTATIONS_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${PRESENTATIONS_SERVICE_ROLE_KEY}`,
    },
  });
  if (html && !res.ok) return json({ error: 'No HTML version of that deck.' }, 404);
  if (!res.ok) return json({ error: 'Deck file not found in storage.' }, 502);
  // Content type is best effort only: Supabase serves HTML bodies as text/plain
  // (anti-XSS), and the dashboard never renders this URL directly — it injects
  // the text into a sandboxed iframe srcdoc.
  return new Response(res.body, { headers: { 'content-type': html ? 'text/html; charset=utf-8' : 'application/pdf' } });
});

// Auth: change your own password
// Requires the current password (not just a valid session) so a hijacked-but-
// still-valid token can't lock the real owner out permanently.
on('POST', '/api/auth/change-password', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const currentPassword = body.currentPassword as string;
  const newPassword = body.newPassword as string;
  if (!currentPassword || !newPassword) return json({ error: 'Current and new password are required.' }, 400);
  if (A.passwordProblem(newPassword)) return json({ error: A.passwordProblem(newPassword) }, 400);
  if (!A.verifyPassword(currentPassword, user!.password_hash)) {
    // 400, not 401 — the session itself is still valid, only the typed
    // password is wrong. The frontend's api() helper force-logs-out on any
    // 401, which a wrong-current-password typo must not trigger.
    return json({ error: 'Current password is incorrect.' }, 400);
  }
  await A.updateUser(user!.id, { password: newPassword });
  const authHeader = req.headers.get('authorization') || '';
  const currentToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  await A.deleteSessionsByUser(user!.id, currentToken);
  await A.logEvent(user!.id, user!.username, 'password_change');
  return json({ ok: true });
});

// Auth: claim your own username (once)
// Only for accounts created via email-only invite (no username yet). Once
// set, further changes go through an admin — matching the picker's
// disabled-once-set rule in the admin edit form.
on('POST', '/api/auth/set-username', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const username = body.username as string | undefined;
  if (!username) return json({ error: 'Username is required.' }, 400);
  if (user!.username) return json({ error: 'Username is already set. Ask an admin to change it.' }, 400);
  const existing = await A.findUserByUsername(username);
  if (existing) return json({ error: 'That username is already taken.' }, 409);
  const updated = await A.updateUser(user!.id, { username });
  await A.logEvent(user!.id, username, 'username_set', `set own username to "${username}"`);
  return json({ user: A.publicUser(updated) });
});

// Auth: forgot password (unauthenticated, like login)
// Always responds with the same generic message regardless of whether the
// username exists or has an email on file — otherwise the response itself
// would let someone probe for valid usernames.
on('POST', '/api/auth/forgot-password', async (req) => {
  const generic = { ok: true, message: 'If that account has an email on file, a reset link has been sent.' };
  const body = await bodyOf(req);
  const username = body.username as string;
  if (!username) return json(generic);
  if (A.tooManyAttempts(`reset:${(req.headers.get('x-forwarded-for') || '').split(',')[0].trim()}`, 5, 5 * 60 * 1000) || A.tooManyAttempts(`reset:${String(username).toLowerCase()}`, 3, 5 * 60 * 1000)) return json(generic);
  const user = await A.findUserByIdentifier(username);
  if (user && user.email) {
    const token = await A.createPasswordReset(user.id);
    const origin = A.linkOrigin(req.headers.get('origin'));
    const resetUrl = `${origin}/?reset=${token}`;
    await Mail.sendPasswordResetEmail({ to: user.email, username: user.username || user.email, resetUrl });
    await A.logEvent(user.id, user.username || user.email, 'password_reset_requested');
  }
  return json(generic);
});

on('POST', '/api/auth/reset-password', async (req) => {
  const body = await bodyOf(req);
  const token = body.token as string;
  const newPassword = body.newPassword as string;
  if (!token || !newPassword) return json({ error: 'Token and new password are required.' }, 400);
  // Checked before the token is consumed so a too-short password doesn't burn the link.
  if (A.passwordProblem(newPassword)) return json({ error: A.passwordProblem(newPassword) }, 400);
  const userId = await A.consumePasswordReset(token);
  if (!userId) return json({ error: 'This reset link is invalid or has expired. Request a new one.' }, 400);
  const user = await A.findUserById(userId);
  await A.updateUser(userId, { password: newPassword });
  await A.deleteSessionsByUser(userId);
  await A.logEvent(userId, user ? (user.username || user.email || '') : '', 'password_reset');
  return json({ ok: true });
});

// Overview (KPIs)
// aumDate is the Platform AUM card's own "as of" date, deliberately separate
// from from/to (which only scope buy/sell/transaction figures) — see
// platformAumAsOf in queries.ts for why. Required, same as /api/funds/top
// below; the frontend always defaults it (to the latest available date)
// before this route is ever called.
on('GET', '/api/overview', requireTab('overview', async (_req, _params, url) => {
  const from = qp(url, 'from'); const to = qp(url, 'to');
  const aumDate = qp(url, 'aumDate');
  if (!aumDate) return json({ error: 'aumDate is required.' }, 400);
  const fundIds = parseFundIds(url);
  const uf = parseUserFilter(url);
  const listing = (qp(url, 'listing') || '').split(',');
  const [users, aum, tx, funds] = await Promise.all([
    runQuery(Q.overviewUsers(uf).sql, Q.overviewUsers(uf).params),
    runQuery(Q.platformAumAsOf(aumDate, fundIds, uf, listing).sql, Q.platformAumAsOf(aumDate, fundIds, uf, listing).params),
    runQuery(Q.overviewTx(from, to, fundIds, uf).sql, Q.overviewTx(from, to, fundIds, uf).params),
    runQuery(Q.overviewFunds(fundIds).sql, Q.overviewFunds(fundIds).params),
  ]);
  return json({ ...users[0], ...aum[0], ...tx[0], ...funds[0] });
}));

// Trends
on('GET', '/api/trends', requireTab('overview', async (_req, _params, url) => {
  const q = Q.trends(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));

// Breakdowns
on('GET', '/api/breakdown/:dimension', requireTab('overview', async (_req, params, url) => {
  const q = Q.breakdownBy(params.dimension, qp(url, 'from'), qp(url, 'to'), parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));

// Funds
// Largest funds/MI by AUM, as of a date, from portfolio_with_code
on('GET', '/api/funds/top/latest-date', requireTab('overview', async () => {
  const d = Q.largestFundsLatestDate();
  const [row] = await runQuery(d.sql, d.params);
  return json({ latestDate: (row?.latest_date as string) || null });
}));
on('GET', '/api/funds/top', requireTab('overview', async (_req, _params, url) => {
  const date = qp(url, 'date');
  if (!date) return json({ error: 'date is required.' }, 400);
  const excludeFunds = qp(url, 'excludeFunds');
  const exclude = excludeFunds ? excludeFunds.split(',').filter(Boolean) : [];
  const q = Q.largestFundsAum(qp(url, 'groupBy') || 'fund', date, exclude, parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));
// Shared by Overview, Performance, Users transactions (fund filter), and Send fund performance (fund picker) — allow any.
on('GET', '/api/funds/types', requireAnyTab(['overview', 'performance', 'users-tx', 'send-fund-performance'], async (_req, _params, url) => {
  const q = Q.fundTypes(parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));
// Shared by Overview (fund-filter dropdown), Performance (trend picker), Users transactions (fund filter), and Send fund performance (fund picker).
on('GET', '/api/funds/list', requireAnyTab(['overview', 'performance', 'users-tx', 'send-fund-performance'], async (_req, _params, url) => {
  const q = Q.fundList(qp(url, 'type'));
  return json(await runQuery(q.sql, q.params));
}));

// Users
on('GET', '/api/users/growth', requireTab('overview', async () => {
  const q = Q.userGrowth();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/verification', requireTab('overview', async (_req, _params, url) => {
  const q = Q.verificationBreakdown(parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/by-province', requireTab('overview', async (_req, _params, url) => {
  const q = Q.usersByProvince(parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/top-cities', requireTab('overview', async (_req, _params, url) => {
  const q = Q.topCitiesByInvestors(qp(url, 'limit'), parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/top-cities-aum', requireTab('overview', async (_req, _params, url) => {
  const q = Q.topCitiesByAum(qp(url, 'limit'), parseFundIds(url), parseUserFilter(url));
  return json(await runQuery(q.sql, q.params));
}));

// Transactions explorer
on('GET', '/api/transactions/filters', requireTab('remisier-tx', async () => {
  const q = Q.txFilterValues();
  const rows = await runQuery(q.sql, q.params);
  return json(rows[0] || { types: [], statuses: [] });
}));
on('GET', '/api/transactions', requireTab('remisier-tx', async (_req, _params, url) => {
  const q = Q.transactions({
    from: qp(url, 'from'), to: qp(url, 'to'), type: qp(url, 'type'), status: qp(url, 'status'),
    search: qp(url, 'search'), limit: qp(url, 'limit') ?? 50, offset: qp(url, 'offset') ?? 0,
  });
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// SInvest transactions (raw KSEI/SInvest custodian feed, paged)
on('GET', '/api/sinvest-transactions', requireTab('sinvest-tx', async (_req, _params, url) => {
  const q = Q.sinvestTransactions({
    from: qp(url, 'from'), to: qp(url, 'to'),
    type: qp(url, 'type'), sid: qp(url, 'sid'), search: qp(url, 'search'),
    limit: qp(url, 'limit') || 50, offset: qp(url, 'offset') || 0,
    sort: qp(url, 'sort'), dir: qp(url, 'dir'),
    amountMin: qp(url, 'amountMin'), amountMax: qp(url, 'amountMax'),
  });
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// Users transactions (any investor, by SID/email/name)
on('GET', '/api/users-transactions', requireTab('users-tx', async (_req, _params, url) => {
  const q2 = qp(url, 'q');
  const fundName = qp(url, 'fundName');
  const promo = qp(url, 'promo');
  const q = Q.usersTransactions({
    q: q2, type: qp(url, 'type'), status: qp(url, 'status'), fundId: qp(url, 'fundId'), fundName, promo,
    from: qp(url, 'from'), to: qp(url, 'to'),
    limit: qp(url, 'limit') || 50, offset: qp(url, 'offset') || 0,
    sort: qp(url, 'sort'), dir: qp(url, 'dir'),
    amountMin: qp(url, 'amountMin'), amountMax: qp(url, 'amountMax'), currency: qp(url, 'currency'),
  });
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// Summary panel above that list: subscription/redemption/net flow per day,
// Monday week or month. Type and status stay out of it — both sides always
// count and expired/cancelled rows never do.
on('GET', '/api/users-transactions/summary', requireTab('users-tx', async (_req, _params, url) => {
  const q = Q.usersTransactionsSummary({
    q: qp(url, 'q'), fundId: qp(url, 'fundId'), fundName: qp(url, 'fundName'), promo: qp(url, 'promo'),
    from: qp(url, 'from'), to: qp(url, 'to'), granularity: qp(url, 'granularity'),
    amountMin: qp(url, 'amountMin'), amountMax: qp(url, 'amountMax'), currency: qp(url, 'currency'),
  });
  return json({ rows: await runQuery(q.sql, q.params) });
}));

// Event code tracking (generic — see queries.ts:eventCodeWhere for why
// `field` still picks referrer_code vs sales_code instead of a real event
// column) — funnel, tagged users, cohort, and transaction detail for
// whatever referral/sales codes an eventual event hands out.
// HNWI bonus: the page sends the program's dates and thresholds from
// public/hnwi-bonus-config.js and computes the bonus itself.
on('GET', '/api/hnwi-bonus/data', requireTab('hnwi-bonus', async (_req, _params, url) => {
  const startDate = qp(url, 'startDate') || '';
  const purchaseFrom = qp(url, 'purchaseFrom') || '';
  const purchaseTo = qp(url, 'purchaseTo') || '';
  const programTo = qp(url, 'programTo') || '';
  const minAum = Number(qp(url, 'minAum'));
  const sam = qp(url, 'sam') || '';
  const promo = qpAll(url, 'promo');
  const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (![startDate, purchaseFrom, purchaseTo, programTo].every(isDate)) return json({ error: 'startDate, purchaseFrom, purchaseTo and programTo are required (YYYY-MM-DD).' }, 400);
  if (!(minAum > 0) || !sam || sam.length > 120) return json({ error: 'minAum and sam are required.' }, 400);
  if (!promo.length || promo.length > 20 || !promo.every((c) => /^[A-Za-z0-9_-]{1,60}$/.test(c))) return json({ error: 'promo: 1 to 20 promo codes.' }, 400);
  const c = Q.hnwiBonusCandidates({ promoCodes: promo, purchaseFrom, purchaseTo, startDate, minAum, to: programTo });
  const candidates = await runQuery(c.sql, c.params, { redact: false });
  if (!candidates.length) return json({ candidates, transactions: [] });
  const t = Q.hnwiBonusTransactions({ userIds: candidates.map((r) => r.user_id as string), from: purchaseFrom, to: programTo, samManager: sam });
  return json({ candidates, transactions: await runQuery(t.sql, t.params) });
}));

// Promo recap: raw promo buys and promo participations (with holding
// and fee from portfolio_with_code); the page builds the per-promo summary.
const PROMO_CODE_RE = /^[A-Za-z0-9_*-]{1,60}$/;
on('GET', '/api/promo-recap/data', requireTab('promo-recap', async (_req, _params, url) => {
  const promo = qpAll(url, 'promo');
  const from = qp(url, 'from') || '';
  const to = qp(url, 'to') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return json({ error: 'from and to are required (YYYY-MM-DD).' }, 400);
  if (promo.length > 50 || !promo.every((c) => PROMO_CODE_RE.test(c))) return json({ error: 'promo: up to 50 codes of letters, digits, -, _ or *.' }, 400);
  const q = Q.promoRecapData(from, to, promo);
  const [transactions, participants] = await Promise.all([
    runQuery(q.transactions.sql, q.transactions.params, { redact: false }),
    runQuery(q.participants.sql, q.participants.params, { redact: false }),
  ]);
  return json({ transactions, participants });
}));

// Booth event: the page sends codes and dates from
// public/booth-event-config.js and computes targets and incentives itself.
const BOOTH_CODE_RE = /^[A-Za-z0-9_-]{2,40}$/;
const BOOTH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
on('GET', '/api/booth-event/data', requireTab('booth-event', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  const promo = qpAll(url, 'promo');
  const from = qp(url, 'from') || '';
  const to = qp(url, 'to') || '';
  const sam = qp(url, 'sam') || '';
  if (!codes.length || codes.length > 200 || promo.length > 200 || ![...codes, ...promo].every((c) => BOOTH_CODE_RE.test(c))) {
    return json({ error: 'codes: 1 to 200 codes of letters, digits, - or _.' }, 400);
  }
  if (!BOOTH_DATE_RE.test(from) || !BOOTH_DATE_RE.test(to)) return json({ error: 'from and to are required (YYYY-MM-DD).' }, 400);
  if (!sam || sam.length > 120) return json({ error: 'sam (investment manager name) is required.' }, 400);
  const q = Q.boothEventData({ codes, promoCodes: promo, from, to, samManager: sam });
  const [customers, transactions, plans, fresh] = await Promise.all([
    runQuery(q.customers.sql, q.customers.params, { redact: false }),
    runQuery(q.transactions.sql, q.transactions.params),
    runQuery(q.plans.sql, q.plans.params),
    runQuery(q.fresh.sql, q.fresh.params),
  ]);
  return json({ customers, transactions, plans, fresh });
}));

// Transaction list of the same people (every status except expired and
// cancelled) with contact details and holding days per completed buy. It reads
// a longer stretch of portfolio_fix, so it is a separate call the page makes
// after the main data and gets a higher byte cap.
on('GET', '/api/booth-event/transactions', requireTab('booth-event', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  const promo = qpAll(url, 'promo');
  const from = qp(url, 'from') || '';
  const to = qp(url, 'to') || '';
  const sam = qp(url, 'sam') || '';
  const hold = Number(qp(url, 'hold') || 30);
  if (!codes.length || codes.length > 200 || promo.length > 200 || ![...codes, ...promo].every((c) => BOOTH_CODE_RE.test(c))) {
    return json({ error: 'codes: 1 to 200 codes of letters, digits, - or _.' }, 400);
  }
  if (!BOOTH_DATE_RE.test(from) || !BOOTH_DATE_RE.test(to)) return json({ error: 'from and to are required (YYYY-MM-DD).' }, 400);
  if (!sam || sam.length > 120) return json({ error: 'sam (investment manager name) is required.' }, 400);
  if (!Number.isInteger(hold) || hold < 1 || hold > 365) return json({ error: 'hold: whole days, 1 to 365.' }, 400);
  const q = Q.boothEventTransactions({ codes, promoCodes: promo, from, to, samManager: sam, holdDays: hold });
  return json({ rows: await runQuery(q.sql, q.params, { maxBytes: '4000000000' }) });
}));

on('GET', '/api/event-code/users', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const q = Q.eventCodeUsers(qp(url, 'field'), codes, qp(url, 'from'), qp(url, 'to'), qp(url, 'limit') || 100, qp(url, 'offset') || 0, qp(url, 'sort'), qp(url, 'dir'));
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));
on('GET', '/api/event-code/funnel', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const q = Q.eventCodeFunnel(qp(url, 'field'), codes, qp(url, 'from'), qp(url, 'to'));
  const rows = await runQuery(q.sql, q.params);
  return json(rows[0] || { tagged: 0, verified: 0, transacted: 0, repeat_transacted: 0 });
}));
on('GET', '/api/event-code/cohort', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const q = Q.eventCodeCohort(qp(url, 'field'), codes, qp(url, 'from'), qp(url, 'to'), qp(url, 'grain'), qp(url, 'periods'), qp(url, 'basis'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/event-code/recap', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const q = Q.eventCodeRecap(qp(url, 'field'), codes, qp(url, 'from'), qp(url, 'to'), qp(url, 'type'), qp(url, 'newOnly') === '1');
  const [days, byCode, totals] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.codesSql, q.params),
    runQuery(q.totalsSql, q.params),
  ]);
  return json({ days, byCode, transacting_users: Number(totals[0]?.transacting_users || 0) });
}));
on('GET', '/api/event-code/portfolio', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const q = Q.eventCodePortfolio(qp(url, 'field'), codes, qp(url, 'from'), qp(url, 'to'), qp(url, 'grain'), qp(url, 'periods'));
  const [retention, summary] = await Promise.all([runQuery(q.sql, q.params), runQuery(q.summarySql, q.params)]);
  return json({ retention, summary });
}));
on('GET', '/api/event-code/transactions', requireTab('event-code', async (_req, _params, url) => {
  const codes = qpAll(url, 'codes');
  if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
  const field = qp(url, 'field');
  const referrerCodes = field === 'referrer_code' ? codes : [];
  const salesCodes = field === 'referrer_code' ? [] : codes;
  const q = Q.remisierTransactions({
    referrerCodes, salesCodes,
    type: qp(url, 'type'), status: qp(url, 'status'),
    from: qp(url, 'from'), to: qp(url, 'to'),
    limit: qp(url, 'limit') || 100, offset: qp(url, 'offset') || 0,
    sort: qp(url, 'sort'), dir: qp(url, 'dir'),
    amountMin: qp(url, 'amountMin'), amountMax: qp(url, 'amountMax'), currency: qp(url, 'currency'),
  });
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// AUM history (mi_fee_logs.mi_fee)
on('GET', '/api/aum-history', requireTab('aum', async (_req, _params, url) => {
  const q = Q.aumHistory(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/revenue-trend', requireTab('revenue-trend', async (_req, _params, url) => {
  const q = Q.revenueTrend(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/revenue-trend/drill', requireTab('revenue-trend', async (_req, _params, url) => {
  const period = qp(url, 'period');
  if (!period) return json({ error: 'period is required.' }, 400);
  const q = Q.revenueTrendDrill(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), period);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/aum-history/drill', requireTab('aum', async (_req, _params, url) => {
  const start = qp(url, 'start'), end = qp(url, 'end');
  if (!start || !end) return json({ error: 'start and end are required.' }, 400);
  const q = Q.aumHistoryDrill(start, end);
  return json(await runQuery(q.sql, q.params));
}));

// Top investors (subscribers / redeemers / net deposit)
on('GET', '/api/top-investors', requireTab('top-investors', async (_req, _params, url) => {
  const q = Q.topInvestors({ from: qp(url, 'from'), to: qp(url, 'to'), metric: qp(url, 'metric'), limit: qp(url, 'limit'), direction: qp(url, 'direction') });
  return json(await runQuery(q.sql, q.params));
}));

// User portfolio lookup (search by SID, print one user's portfolio)
on('GET', '/api/users/search', requireAnyTab(['portfolio', 'portfolio-explorer', 'portfolio-fix', 'portfolio-tx', 'portfolio-sinvest', 'spt', 'send-statement', 'send-fund-performance', 'user-behavior'], async (_req, _params, url) => {
  const q = Q.userSearch(qp(url, 'q'));
  return json(await runQuery(q.sql, q.params));
}));
// Find-all-by-code for the Portfolio tabs' bulk-export basket — same lookup
// Remisier sharing uses (remisierUsers), just reachable by anyone with
// portfolio access instead of gated on the remisier tabs.
on('GET', '/api/users/by-code', requireAnyTab(['portfolio', 'portfolio-explorer', 'portfolio-fix', 'portfolio-tx', 'portfolio-sinvest', 'send-statement', 'send-fund-performance'], async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const q = Q.remisierUsers(qp(url, 'field') || '', code);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/portfolio', requireTab('portfolio', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId'); const sid = qp(url, 'sid');
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const date = qp(url, 'date');
  const d = Q.userHoldingsLatestDate(sid);
  const h = date ? Q.userHoldingsAsOf(sid, date) : Q.userHoldings(userId);
  const s = Q.userPortfolioSplit(userId);
  const p = Q.userPerformance(sid);
  const a = Q.userAumHistory(sid);
  const rt = Q.userRecentTransactions(userId);
  const [dRows, holdings, splitRows, performance, history, recentTx] = await Promise.all([
    runQuery(d.sql, d.params),
    runQuery(h.sql, h.params),
    runQuery(s.sql, s.params),
    runQuery(p.sql, p.params),
    runQuery(a.sql, a.params),
    runQuery(rt.sql, rt.params),
  ]);
  const latestDate = (dRows[0]?.latest_date as string) || null;
  // A named individual's holdings, not aggregate BigQuery analytics — worth
  // its own audit trail entry (who looked up which investor, and when).
  await A.logEvent(user!.id, user!.username, 'view_portfolio', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  // Regular/bonus split is always current-live (portfolios/bonus_portfolios
  // don't have history), so it doesn't make sense to show it as if it were
  // "as of" a past date — omit it in that mode rather than show a misleading number.
  return json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null, latestDate });
}));

// Portfolio (Fix): same as Portfolio (PWC) above, but the as-of-date
// snapshot is read from portfolio_fix instead of portfolio_with_code (see
// userHoldingsAsOfFix in queries.ts for why). Live (no date) holdings are
// identical to Portfolio (PWC) — both read the same real-time userHoldings().
on('GET', '/api/portfolio-fix', requireTab('portfolio-fix', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId'); const sid = qp(url, 'sid');
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const date = qp(url, 'date');
  const d = Q.userHoldingsLatestDateFix(sid);
  const h = date ? Q.userHoldingsAsOfFix(sid, date) : Q.userHoldings(userId);
  const s = Q.userPortfolioSplit(userId);
  const p = Q.userPerformanceFix(sid);
  const a = Q.userAumHistoryFix(sid);
  const rt = Q.userRecentTransactions(userId);
  const [dRows, holdings, splitRows, performance, history, recentTx] = await Promise.all([
    runQuery(d.sql, d.params),
    runQuery(h.sql, h.params),
    runQuery(s.sql, s.params),
    runQuery(p.sql, p.params),
    runQuery(a.sql, a.params),
    runQuery(rt.sql, rt.params),
  ]);
  const latestDate = (dRows[0]?.latest_date as string) || null;
  await A.logEvent(user!.id, user!.username, 'view_portfolio_fix', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  return json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null, latestDate });
}));

// Portfolio (TX): holdings with avg_buy_price computed straight from
// the transaction ledger (see userHoldingsFromTx in queries.ts) instead of
// trusting portfolios.initial_price. An as-of-date reconstructs holdings
// purely from transactions up to that date (userHoldingsFromTxAsOf) — bonus
// units are excluded in that mode since bonus_portfolios has no history to
// reconstruct from (see its comment in queries.ts). AUM chart
// comes from the ledger x NAV (userAumHistoryFromTx), performance reuses
// portfolio_fix.
on('GET', '/api/portfolio-tx', requireTab('portfolio-tx', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId'); const sid = qp(url, 'sid');
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const date = qp(url, 'date');
  const h = date ? Q.userHoldingsFromTxAsOf(userId, date) : Q.userHoldingsFromTx(userId);
  const s = Q.userPortfolioSplit(userId);
  const p = Q.userPerformanceFix(sid);
  const a = Q.userAumHistoryFromTx(userId);
  const rt = Q.userRecentTransactions(userId);
  const [holdings, splitRows, performance, history, recentTx] = await Promise.all([
    runQuery(h.sql, h.params),
    runQuery(s.sql, s.params),
    runQuery(p.sql, p.params),
    runQuery(a.sql, a.params),
    runQuery(rt.sql, rt.params),
  ]);
  await A.logEvent(user!.id, user!.username, 'view_portfolio_tx', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  return json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null });
}));

// Portfolio (SInvest): same as Portfolio (TX), but holdings are built
// entirely from the custodian feed (sinvest.trx_history) instead of the
// app's own transactions table (see sinvestHoldings/sinvestHoldingsAsOf in
// queries.ts). split/performance/history still come from the app's own live
// state and portfolio_fix — those aren't sourced from sinvest.
on('GET', '/api/portfolio-sinvest', requireTab('portfolio-sinvest', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId'); const sid = qp(url, 'sid');
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const date = qp(url, 'date');
  const h = date ? Q.sinvestHoldingsAsOf(sid, date) : Q.sinvestHoldings(sid);
  const s = Q.userPortfolioSplit(userId);
  const p = Q.userPerformanceFix(sid);
  const a = Q.userAumHistoryFix(sid);
  const rt = Q.sinvestTransactions({ sid, limit: 8 });
  const [holdings, splitRows, performance, history, recentTx] = await Promise.all([
    runQuery(h.sql, h.params),
    runQuery(s.sql, s.params),
    runQuery(p.sql, p.params),
    runQuery(a.sql, a.params),
    runQuery(rt.sql, rt.params),
  ]);
  await A.logEvent(user!.id, user!.username, 'view_portfolio_sinvest', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  return json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null });
}));

// SPT: yearly tax summary from the custodian feed; portfolio_fix only validates the latest snapshot.
async function sptData(sid: string, year: number, srcIn?: string) {
  if (!/^[A-Za-z0-9]{3,30}$/.test(sid) || !(year >= 2000 && year <= new Date().getFullYear())) return null;
  const src = srcIn === 'db' ? 'db' : 'sinvest';
  const l = Q.sptLedger(sid, src), f = Q.sptFix(sid);
  const [rows, fix] = await Promise.all([runQuery(l.sql, l.params), runQuery(f.sql, f.params)]);
  const cutoff = fix[0] ? new Date(Date.parse(String(fix[0].d)) - 864e5).toISOString().slice(0, 10).replace(/-/g, '') : undefined;
  const r = Q.sptCompute(rows, year, cutoff);
  const fc = fix[0] ? Number(fix[0].cost) : 0;
  const check = fix[0] && { date: fix[0].d, fixCost: fc, calcCost: r.cutCost, diffPct: fc ? Math.round(((r.cutCost as number) - fc) / fc * 1e4) / 100 : null };
  return { sid, src, rows: rows.length, last: rows.reduce((m: string, x) => (String(x.d) > m ? String(x.d) : m), ''), report: r, check };
}
on('GET', '/api/spt', requireTab('spt', async (_req, _params, url, user) => {
  const d = await sptData(qp(url, 'sid') || '', Number(qp(url, 'year')), qp(url, 'src') || undefined);
  if (!d) return json({ error: 'Valid SID and year are required.' }, 400);
  if (!d.rows) return json({ error: `No ${d.src === 'db' ? 'backoffice' : 'SInvest'} transactions for this SID.` }, 404);
  await A.logEvent(user!.id, user!.username, 'view_spt', `SID ${d.sid} ${d.report.year}`);
  return json(d);
}));
on('GET', '/api/spt/pdf', requireTab('spt', async (_req, _params, url) => {
  const d = await sptData(qp(url, 'sid') || '', Number(qp(url, 'year')), qp(url, 'src') || undefined);
  if (!d || !d.rows) return json({ error: d ? `No ${d.src === 'db' ? 'backoffice' : 'SInvest'} transactions for this SID.` : 'Valid SID and year are required.' }, d ? 404 : 400);
  const buf = await sptReport({ sid: d.sid, ...d.report } as Parameters<typeof sptReport>[0]);
  return new Response(new Uint8Array(buf), { headers: { 'content-type': 'application/pdf' } });
}));

// Portfolio Explorer (goal_snapshots, point-in-time by date)
on('GET', '/api/portfolio-explorer', requireTab('portfolio-explorer', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId');
  if (!userId) return json({ error: 'userId is required.' }, 400);
  // Always look up the latest available snapshot date, even when a specific
  // date was requested — the UI shows it alongside asOfDate so it's obvious
  // whether the picked date actually has data, and how it compares to "now".
  const d = Q.goalLatestSnapshotDate(userId);
  const [dRow] = await runQuery(d.sql, d.params);
  const latestDate = (dRow?.latest_date as string) || null;
  const asOfDate = qp(url, 'date') || latestDate || undefined;
  if (!asOfDate) return json({ asOfDate: null, latestDate: null, holdings: [], byGoal: [], performance: [], history: [] });
  const h = Q.goalUserHoldings(userId, asOfDate);
  const b = Q.goalUserHoldingsByGoal(userId, asOfDate);
  const p = Q.goalAumPerformance(userId);
  const a = Q.goalAumHistory(userId);
  const [holdings, byGoal, performance, history] = await Promise.all([
    runQuery(h.sql, h.params),
    runQuery(b.sql, b.params),
    runQuery(p.sql, p.params),
    runQuery(a.sql, a.params),
  ]);
  await A.logEvent(user!.id, user!.username, 'view_portfolio', `SID ${qp(url, 'sid') || userId} as of ${asOfDate} (explorer)`);
  return json({ asOfDate, latestDate, holdings, byGoal, performance, history });
}));

// HNWI (High Net Worth Individual): investors above an AUM threshold, as
// of a date, from portfolio_with_code
on('GET', '/api/hnwi/latest-date', requireTab('hnwi', async () => {
  const d = Q.hnwiLatestDate();
  const [row] = await runQuery(d.sql, d.params);
  return json({ latestDate: row?.latest_date || null });
}));
on('GET', '/api/hnwi/total', requireTab('hnwi', async (_req, _params, url) => {
  const date = qp(url, 'date');
  if (!date) return json({ error: 'date is required.' }, 400);
  const q = Q.hnwiTotal(date, qp(url, 'minAum'), qp(url, 'maxAum'), qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/hnwi/by-fund', requireTab('hnwi', async (_req, _params, url) => {
  const date = qp(url, 'date');
  if (!date) return json({ error: 'date is required.' }, 400);
  const q = Q.hnwiByFund(date, qp(url, 'minAum'), qp(url, 'maxAum'), qp(url, 'minFundAum'), qp(url, 'maxFundAum'), qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));

// Dormant win-back: computed live from main.transactions, see
// queries.js (DORMANT_EPISODES_CTE) for the gap/conversion methodology
on('GET', '/api/dormant/conversion-summary', requireTab('dormant', async () => {
  const q = Q.dormantConversionSummary();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/dormant/repeat-buyers', requireTab('dormant', async () => {
  const q = Q.dormantRepeatBuyers();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/dormant/time-to-convert', requireTab('dormant', async () => {
  const q = Q.dormantTimeToConvert();
  return json(await runQuery(q.sql, q.params));
}));

// Kalcer (ambassadors): raw referral links + dated AUM, no bonus math
// (see queries.ts)
on('GET', '/api/kalcer/latest-date', requireTab('kalcer', async () => {
  const q = Q.kalcerLatestDate();
  const [row] = await runQuery(q.sql, q.params);
  return json({ latestDate: (row?.latest_date as string) || null });
}));
on('GET', '/api/kalcer/summary', requireTab('kalcer', async (_req, _params, url) => {
  const date = qp(url, 'date');
  if (!date) return json({ error: 'date is required.' }, 400);
  const q = Q.kalcerAmbassadorSummary(date, qp(url, 'q'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/kalcer/detail', requireTab('kalcer', async (_req, _params, url) => {
  const date = qp(url, 'date');
  if (!date) return json({ error: 'date is required.' }, 400);
  const q = Q.kalcerReferralDetail(date, qp(url, 'q'));
  return json(await runQuery(q.sql, q.params));
}));

// Push delivery: FCM's own send-pipeline health log (own dataset)
on('GET', '/api/push/trend', requireTab('push', async (_req, _params, url) => {
  const q = Q.pushTrend(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/push/by-campaign', requireTab('push', async (_req, _params, url) => {
  const q = Q.pushByCampaign(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/push/by-platform', requireTab('push', async (_req, _params, url) => {
  const q = Q.pushByPlatform(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// Marketing attribution: Adjust's mobile attribution events (own dataset) --
on('GET', '/api/marketing/funnel', requireTab('marketing', async (_req, _params, url) => {
  const q = Q.marketingFunnelByChannel(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// App health: Crashlytics + Performance Monitoring (own datasets)
on('GET', '/api/app-health/crashes', requireTab('app-health', async (_req, _params, url) => {
  const q = Q.appCrashIssues(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/app-health/performance', requireTab('app-health', async (_req, _params, url) => {
  const q = Q.appPerfTraces(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// Investor journey (tab id user-behavior): one investor's GA4 events
// (user_id) and transactions on one timeline, see queries.ts
on('GET', '/api/behavior/user', requireTab('user-behavior', async (_req, _params, url, user) => {
  const userId = qp(url, 'userId');
  if (!userId) return json({ error: 'userId is required.' }, 400);
  const p = Q.behaviorUserProfile(userId, qp(url, 'from'), qp(url, 'to'));
  const t = Q.behaviorUserTimeline(userId, qp(url, 'from'), qp(url, 'to'));
  const [profile, timeline] = await Promise.all([runQuery(p.sql, p.params), runQuery(t.sql, t.params)]);
  // A named individual's activity, not aggregate analytics: audited like a portfolio lookup.
  await A.logEvent(user!.id, user!.username || user!.email || '', 'view_user_journey', `SID ${val(profile[0]?.sid) || userId}`);
  return json({ profile: profile[0] || null, timeline });
}));

// Analysis tabs: GA4 app events joined to the main database by
// user_id, one tab each for buying, onboarding, selling, app features and
// the sign-up funnel, see queries.ts
const ANALYSIS_ROUTES: [string, string, Record<string, (from?: string, to?: string) => Q.Query>][] = [
  ['subscription-analysis', 'subscription', {
    funnel: Q.subscriptionFunnel, entry: Q.subscriptionEntry, dropoff: Q.subscriptionDropoff,
    payment: Q.subscriptionPayment, intent: Q.behaviorIntentNoBuy, drivers: Q.subscriptionDrivers,
    hours: Q.subscriptionHours, chips: Q.subscriptionChips, profile: Q.subscriptionProfile,
  }],
  ['onboarding-analysis', 'onboarding', { funnel: Q.onboardingFunnel, outcome: Q.onboardingOutcome }],
  ['redemption-analysis', 'redemption', {
    funnel: Q.redemptionFunnel, switching: Q.switchingFunnel, profile: Q.redemptionProfile, signals: Q.redemptionSignals,
  }],
  ['engagement-analysis', 'engagement', {
    daily: Q.behaviorDaily, segments: Q.behaviorSegments, push: Q.behaviorPushImpact, products: Q.behaviorProductInterest,
    features: Q.engagementFeatures, search: Q.engagementSearch, discovery: Q.engagementDiscovery, activity: Q.engagementActivity,
  }],
  ['product-funnel', 'product-funnel', {
    steps: Q.productFunnelSteps, timing: Q.productFunnelTiming, stops: Q.productFunnelStops, installs: Q.productFunnelInstalls,
    uninstalls: Q.productFunnelUninstalls,
  }],
  ['mis-report', 'mis', {
    daily: Q.misDailyReport, weekly: Q.misWeeklyReport, monthly: Q.misMonthlySummary, sales: Q.misSalesDaily,
  }],
  ['mis-channel', 'mch', { funnel: Q.misChannelFunnel, aum: Q.misChannelAum }],
];
for (const [tab, prefix, builders] of ANALYSIS_ROUTES) {
  for (const [key, build] of Object.entries(builders)) {
    on('GET', `/api/${prefix}/${key}`, requireTab(tab, async (_req, _params, url) => {
      const q = build(qp(url, 'from'), qp(url, 'to'));
      return json(await runQuery(q.sql, q.params));
    }));
  }
}
// How well GA4 and the main database line up, shown on every analysis tab.
on('GET', '/api/analysis/coverage', requireAnyTab(ANALYSIS_ROUTES.map(([tab]) => tab), async (_req, _params, url) => {
  const q = Q.analysisCoverage(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// "Data as of" note under each section: last write time per warehouse table. Any logged-in user.
on('GET', '/api/data-freshness', async () => {
  const q = Q.dataFreshness();
  return json(await runQuery(q.sql, q.params));
});

// MIS Report manual download input (upsert)
on('POST', '/api/mis/download', requireTab('mis-report', async (req, _params, _url, _user) => {
  const body = await bodyOf(req);
  const rows = (Array.isArray(body) ? body : [body]) as Array<{ date: string; ios?: number; android?: number; uninstall?: number }>;
  if (!rows.length || rows.length > 62) return json({ error: 'rows: 1-62 required' }, 400);
  if (rows.some((r) => !/^\d{4}-\d{2}-\d{2}$/.test(r?.date) || (['ios', 'android', 'uninstall'] as const).some((k) => r[k] != null && (r[k] as unknown) !== '' && !Number.isInteger(Number(r[k]))))) {
    return json({ error: 'date YYYY-MM-DD and integer ios/android/uninstall required' }, 400);
  }
  const q = Q.misDownloadUpsert(rows); await runQuery(q.sql, q.params);
  return json({ ok: true, updated: rows.length });
}));

// Product performance (NAV % change per fund type)
on('GET', '/api/product-performance', requireTab('performance', async () => {
  const q = Q.productPerformance();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/product-performance/detail', requireTab('performance', async (_req, _params, url) => {
  const q = Q.productPerformanceDetail(qp(url, 'asOf'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/product-performance/trend', requireTab('performance', async (_req, _params, url) => {
  const q = Q.fundNavTrend({
    type: qp(url, 'type'), period: qp(url, 'period'), limit: qp(url, 'limit'),
    funds: qpAll(url, 'funds'),
  });
  return json(await runQuery(q.sql, q.params));
}));

// Growth: campaigns, referrals, switching, manager/demographic AUM
on('GET', '/api/campaigns/performance', requireTab('growth', async (_req, _params, url) => {
  const q = Q.campaignPerformance(qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/switching/top-pairs', requireTab('growth', async (_req, _params, url) => {
  const q = Q.switchingTopPairs(qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/funds/by-manager', requireTab('growth', async (_req, _params, url) => {
  const q = Q.aumByManager(qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/aum-by-risk', requireTab('growth', async () => {
  const q = Q.aumByRisk();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/users/aum-by-income', requireTab('growth', async () => {
  const q = Q.aumByIncome();
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/referrals/top', requireTab('growth', async (_req, _params, url) => {
  const q = Q.topReferrers(qp(url, 'limit'));
  return json(await runQuery(q.sql, q.params));
}));

// Reconciliation: app ledger vs custodian (sinvest) feed
on('GET', '/api/reconciliation', requireTab('reconciliation', async (_req, _params, url) => {
  const q = Q.reconciliationDaily(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// Revenue: management fee earned per fund/period
on('GET', '/api/revenue', requireTab('revenue', async (_req, _params, url) => {
  const q = Q.revenueDetail(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/revenue/summary', requireTab('revenue', async (_req, _params, url) => {
  const q = Q.revenueMonthlySummary(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));

// Revenue v2: same as Revenue above, but AUM sourced from goal_snapshots
on('GET', '/api/revenue-v2', requireTab('revenue2', async (_req, _params, url) => {
  const q = Q.revenueV2Detail(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/revenue-v2/summary', requireTab('revenue2', async (_req, _params, url) => {
  const q = Q.revenueV2MonthlySummary(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));

// User lifetime: Revenue (PWC) math grouped per investor, plus the
// lifetime dates (registration / first buy / holding span) around it
on('GET', '/api/user-lifetime', requireTab('user-lifetime', async (_req, _params, url) => {
  const limit = Math.min(Number(qp(url, 'limit')) || 200, 2000);
  const q = Q.userLifetimeUsers(qp(url, 'from'), qp(url, 'to'), qp(url, 'fund'), qp(url, 'mi'), qp(url, 'sid'), limit);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/user-lifetime/summary', requireTab('user-lifetime', async (_req, _params, url) => {
  const q = Q.userLifetimeSummary(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/user-lifetime/detail', requireTab('user-lifetime', async (_req, _params, url) => {
  const sid = qp(url, 'sid');
  if (!sid) return json({ error: 'sid is required.' }, 400);
  const q = Q.userLifetimeDetail(sid, qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'fund'), qp(url, 'mi'));
  return json(await runQuery(q.sql, q.params));
}));

// Campaign revenue: management fee earned on promo-locked units
on('GET', '/api/campaign-revenue', requireTab('campaign-revenue', async (_req, _params, url) => {
  const q = Q.campaignRevenueDetail(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'promo'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/campaign-revenue/campaigns', requireTab('campaign-revenue', async (_req, _params, url) => {
  const q = Q.campaignRevenueByCampaign(qp(url, 'from'), qp(url, 'to'), qp(url, 'promo'));
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/campaign-revenue/summary', requireTab('campaign-revenue', async (_req, _params, url) => {
  const q = Q.campaignRevenueSummary(qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), qp(url, 'promo'));
  return json(await runQuery(q.sql, q.params));
}));

// Referral program: Sep-Dec 2026 T&C eligibility report
// inviteeDateField='created_at' here so "qualifying" (and everything derived
// from it below) is scoped to the same registered-in-period population as
// referralInviterStats()'s "Invited"/"Transacted" — otherwise an invitee who
// registered before the period but transacted inside it could count as
// "qualifying"/"Eligible" while being entirely absent from the leaderboard's
// own Invited/Transacted, breaking that funnel.
on('GET', '/api/referral-program/detail', requireTab('referral-program', async (_req, _params, url) => {
  const q = Q.referralProgramDetail(qp(url, 'from'), qp(url, 'to'), 'created_at');
  return json(computeReferralEligibility(await runQuery(q.sql, q.params)));
}));

// Per-inviter leaderboard: the frontend merges this with the detail rows
// above (grouped by inviter_sid) for the full invited->transacted->
// qualifying->pending/eligible funnel — see queries.ts:referralInviterStats.
on('GET', '/api/referral-program/inviter-stats', requireTab('referral-program', async (_req, _params, url) => {
  const q = Q.referralInviterStats(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

// Row-level roster behind the leaderboard's "Invited" count — see
// queries.ts:referralInvitedUsers.
on('GET', '/api/referral-program/invited', requireTab('referral-program', async (_req, _params, url) => {
  const q = Q.referralInvitedUsers(qp(url, 'from'), qp(url, 'to'), false);
  return json(await runQuery(q.sql, q.params));
}));

// Referral program (kyc based): an exact copy of the section above —
// same T&C eligibility rule, same detail-row shape, same leaderboard shape —
// with exactly one thing swapped throughout: every place the main tab gates
// the funnel by the invitee's registration date (invitee.created_at) this
// one gates it by their KYC verification date (invitee.verified_at) instead,
// same 1-day grace window. See queries.ts:referralInviterStatsAlt and
// referralProgramDetail's inviteeDateField param. Own tab permission
// ('referral-program-alt', kept as-is so existing dashboard_users.allowed_tabs
// grants don't silently break) so it's assignable independently of the main
// section.
on('GET', '/api/referral-program-alt/detail', requireTab('referral-program-alt', async (_req, _params, url) => {
  const q = Q.referralProgramDetail(qp(url, 'from'), qp(url, 'to'), 'verified_at');
  return json(computeReferralEligibility(await runQuery(q.sql, q.params)));
}));

on('GET', '/api/referral-program-alt/inviter-stats', requireTab('referral-program-alt', async (_req, _params, url) => {
  const q = Q.referralInviterStatsAlt(qp(url, 'from'), qp(url, 'to'));
  return json(await runQuery(q.sql, q.params));
}));

on('GET', '/api/referral-program-alt/invited', requireTab('referral-program-alt', async (_req, _params, url) => {
  const q = Q.referralInvitedUsers(qp(url, 'from'), qp(url, 'to'), true);
  return json(await runQuery(q.sql, q.params));
}));

// Remisier sharing: management fee revenue for one remisier's users,
// from goal_snapshots, split as a portion of the AperD share
on('GET', '/api/remisier/users', requireAnyTab(['remisier', 'remisier-pwc'], async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const q = Q.remisierUsers(qp(url, 'field') || '', code);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/remisier/revenue', requireTab('remisier', async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const portion = Number(qp(url, 'portion')) || 0;
  const q = Q.remisierRevenueDetail(qp(url, 'field') || '', code, qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), portion);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/remisier/revenue/summary', requireTab('remisier', async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const portion = Number(qp(url, 'portion')) || 0;
  const q = Q.remisierRevenueSummary(qp(url, 'field') || '', code, qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), portion);
  return json(await runQuery(q.sql, q.params));
}));
// Remisier sharing (portfolio_with_code): same as above, AUM sourced
// from mi_fee_logs.portfolio_with_code instead of goal_snapshots
on('GET', '/api/remisier/revenue-pwc', requireTab('remisier-pwc', async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const portion = Number(qp(url, 'portion')) || 0;
  const q = Q.remisierRevenuePwcDetail(qp(url, 'field') || '', code, qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), portion);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/remisier/revenue-pwc/summary', requireTab('remisier-pwc', async (_req, _params, url) => {
  const code = qp(url, 'code');
  if (!code) return json({ error: 'code is required.' }, 400);
  const portion = Number(qp(url, 'portion')) || 0;
  const q = Q.remisierRevenuePwcSummary(qp(url, 'field') || '', code, qp(url, 'from'), qp(url, 'to'), qp(url, 'granularity'), portion);
  return json(await runQuery(q.sql, q.params));
}));
on('GET', '/api/remisier/transactions', requireTab('remisier-tx', async (_req, _params, url) => {
  const referrerCodes = qpAll(url, 'referrerCodes');
  const salesCodes = qpAll(url, 'salesCodes');
  if (!referrerCodes.length && !salesCodes.length) return json({ error: 'At least one referrer_code or sales_code is required.' }, 400);
  const q = Q.remisierTransactions({
    referrerCodes, salesCodes,
    type: qp(url, 'type'), status: qp(url, 'status'),
    from: qp(url, 'from'), to: qp(url, 'to'),
    limit: qp(url, 'limit') || 100, offset: qp(url, 'offset') || 0,
    sort: qp(url, 'sort'), dir: qp(url, 'dir'),
    amountMin: qp(url, 'amountMin'), amountMax: qp(url, 'amountMax'), currency: qp(url, 'currency'),
  });
  const [rows, countRows] = await Promise.all([
    runQuery(q.sql, q.params),
    runQuery(q.countSql!, q.params),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// Predictive models (BigQuery ML)
on('GET', '/api/ml/status', requireTab('predict', async () => {
  try {
    const models = await ML.status();
    return json({ ready: models.length > 0, models });
  } catch {
    return json({ ready: false, models: [] }); // ml dataset not created yet
  }
}));
on('GET', '/api/predict/aum', requireTab('predict', async (_req, _params, url) => json(await ML.aumForecast(qp(url, 'horizon')))));
on('GET', '/api/predict/transactions', requireTab('predict', async (_req, _params, url) => json(await ML.txForecast(qp(url, 'horizon')))));
on('GET', '/api/predict/churn', requireTab('predict', async (_req, _params, url) => json(await ML.churnPredictions(qp(url, 'limit')))));
on('GET', '/api/churn/overview', requireTab('predict', async () => json(await ML.churnOverview())));
on('GET', '/api/retention/cohorts', requireTab('predict', async (_req, _params, url) => json(await ML.retentionCohorts(qp(url, 'months')))));
on('GET', '/api/retention/aum-cohorts', requireTab('predict', async (_req, _params, url) => json(await ML.aumRetentionCohorts(qp(url, 'months')))));

// When these models last (re)trained, and who/what triggered it — read from
// the audit log rather than a dedicated table, since a training run is
// already a loggable event and this is its only consumer.
on('GET', '/api/ml/retrain-status', requireTab('predict', async () => {
  const [last] = await A.listAuditLog({ action: 'ml_retrain', limit: 1 });
  return json(last ? { lastRetrainedAt: last.created_at, lastRetrainedBy: last.username, detail: last.detail } : { lastRetrainedAt: null });
}));
// Manual "Retrain now" — superuser-gated since it burns real BigQuery
// compute on demand (the automatic path is the monthly cron below).
on('POST', '/api/ml/retrain', requireSuperuser(async (_req, _params, _url, user) => {
  const result = await MLTrain.retrainModels();
  const detail = result.steps.map((s) => `${s.step}: ${s.ok ? 'ok' : `failed (${s.error})`}`).join('; ');
  await A.logEvent(user!.id, user!.username, 'ml_retrain', detail);
  return json(result);
}));

// Generic multi-table explorer
on('GET', '/api/explore/_meta', requireTab('explorer', () => json(EX.meta())));

on('GET', '/api/explore/:dataset/filters/:filter', requireTab('explorer', async (_req, params) => {
  const sql = EX.filterValuesSql(params.dataset, params.filter);
  if (!sql) return json({ values: [] });
  const rows = await runQuery(sql, {});
  return json({ values: rows.map((r) => r.v).filter((v) => v !== null) });
}));

on('GET', '/api/explore/:dataset', requireTab('explorer', async (_req, params, url) => {
  const q: Record<string, string | undefined> = Object.fromEntries(url.searchParams.entries());
  const { sql, countSql, params: bqParams } = EX.buildExplore(params.dataset, q);
  const [rows, countRows] = await Promise.all([
    runQuery(sql, bqParams),
    runQuery(countSql, bqParams),
  ]);
  return json({ rows, total: Number(countRows[0]?.total || 0) });
}));

// Ask (natural language -> SQL via Anthropic)
on('GET', '/api/ask/tables', requireTab('ask', () => json({ tables: TABLES })));

on('POST', '/api/ask', requireTab('ask', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const question = String(body.question || '').trim();
  const context = String(body.context || '').trim() || null;
  // Last few turns of this conversation, for follow-up questions ("now split
  // that by month") — capped so the prompt doesn't grow unbounded.
  const rawHistory = (body.history || []) as unknown[];
  const history = Array.isArray(rawHistory)
    ? rawHistory.filter((h): h is { question: string; sql: string } =>
        !!h && typeof (h as { question?: unknown }).question === 'string' && typeof (h as { sql?: unknown }).sql === 'string')
      .slice(-20)
    : [];
  if (!question) return json({ error: 'Type a question first.' }, 400);
  // Same step-up check as /api/sql/run: a superuser can lift column
  // redaction for one question, but only by re-proving their password on
  // this specific request.
  let redact = true;
  if (body.unredact) {
    if (!user!.is_superuser) return json({ error: 'Only a superuser can include restricted columns.' }, 403);
    if (!body.password || !A.verifyPassword(String(body.password), user!.password_hash)) {
      return json({ error: 'Incorrect password.' }, 401);
    }
    redact = false;
  }
  try {
    const { sql, rows, answer, action } = await ask(question, context, history, user, { redact, tabs: body.tabs });
    await A.logEvent(user!.id, user!.username, 'ask', `${question} (${action ? `action ${action.type}` : answer ? 'answered without data' : `${rows.length} rows`})` + (redact ? '' : ' [unredacted]'));
    return json({ sql, rows, count: rows.length, answer, action });
  } catch (err) {
    console.error('[POST /api/ask]', (err as Error).message);
    await A.logEvent(user!.id, user!.username, 'ask', `${question}, failed: ${(err as Error).message}`);
    return json({ error: (err as Error).message, sql: (err as { sql?: string }).sql || null }, 400);
  }
}));

on('POST', '/api/ask/chart', requireTab('ask', async (req) => {
  const body = await bodyOf(req);
  const { question, rows, hint } = body as { question?: string; rows?: Record<string, unknown>[]; hint?: string };
  return json(await suggestChart(question, rows || [], hint));
}));

on('POST', '/api/ask/explain', requireTab('ask', async (req) => {
  const body = await bodyOf(req);
  const { question, rows, lang } = body as { question?: string; rows?: Record<string, unknown>[]; lang?: string };
  return json(await explainResult(question, rows || [], lang));
}));

// AI Insights tab. Each call is independent so the page can load them on demand
// (the churn list and the watchdog scan real tables, the digest calls the model).
on('GET', '/api/ai/digest', requireTab('ai-insights', async (_req, _params, url) => json(await Insights.digest(qp(url, 'lang')))));
on('GET', '/api/ai/anomalies', requireTab('ai-insights', async () => json(await Insights.anomalies())));
on('GET', '/api/ai/churn-actions', requireTab('ai-insights', async () => json(await Insights.churnActions())));
on('GET', '/api/ai/watchdog', requireTab('ai-insights', async (_req, _params, url) => json(await Insights.watchdog(qp(url, 'lang')))));
on('POST', '/api/ai/portfolio-narrative', requireAnyTab(['portfolio', 'portfolio-explorer', 'portfolio-fix', 'portfolio-tx', 'portfolio-sinvest'], async (req, _params, _url, user) => {
  const { userId, sid, lang } = await bodyOf(req) as { userId?: string; sid?: string; lang?: string };
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const out = await Insights.portfolioNarrative(userId, sid, lang);
  await A.logEvent(user!.id, user!.username, 'view_portfolio_narrative', `SID ${sid}`);
  return json(out);
}));

// SQL Lab
on('POST', '/api/sql/estimate', requireTab('sql', async (req) => {
  const body = await bodyOf(req);
  const v = validateAdHoc(String(body.sql || ''));
  if (!v.ok) return json({ error: v.error }, 400);
  const { bytes } = await dryRun(capRows(v.sql, (body.limit as number) || 5000));
  return json({ bytes, withinLimit: bytes <= Number(MAX_BYTES_BILLED) });
}));

on('POST', '/api/sql/run', requireTab('sql', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const v = validateAdHoc(String(body.sql || ''));
  if (!v.ok) return json({ error: v.error }, 400);
  // Restricted columns (password, KYC fields, etc.) are redacted from every
  // result by default (see runQuery/redactSensitiveColumns in bigquery.ts).
  // A superuser can lift that for one query, but only by re-proving their
  // identity with their current password on this specific request.
  let redact = true;
  if (body.unredact) {
    if (!user!.is_superuser) return json({ error: 'Only a superuser can include restricted columns.' }, 403);
    if (!body.password || !A.verifyPassword(String(body.password), user!.password_hash)) {
      return json({ error: 'Incorrect password.' }, 401);
    }
    redact = false;
  }
  const rows = await runQuery(capRows(v.sql, (body.limit as number) || 5000), {}, { redact });
  await A.logEvent(user!.id, user!.username, 'sql_run', v.sql.slice(0, 300) + (redact ? '' : ' [unredacted]'));
  return json({ rows, count: rows.length });
}));

// A PDF is built in memory page by page; a year of transactions is thousands
// of pages and exhausts the function, so it is capped (CSV/Excel are not).
const PDF_MAX_ROWS = 5000;
// Exports
on('POST', '/api/export', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const source = body.source as string;
  const format = (body.format as string) || 'csv';
  const filename = (body.filename as string) || 'export';
  const limit = body.limit as number | undefined;
  const tab = EXPORT_SOURCE_TAB[source];
  if (!tab) return json({ error: 'Unknown export source.' }, 400);
  if (!A.userCan(user, tab)) return json({ error: 'You do not have access to this export.' }, 403);
  const username = user!.username;
  await A.logEvent(user!.id, username, 'export', `${source} (${format}) as "${filename}"`);
  let rows: Record<string, unknown>[] = [];
  let pctCols: string[] = [];

  if (source === 'sql' || source === 'ask_result') {
    const v = validateAdHoc(String(body.sql || ''));
    if (!v.ok) return json({ error: v.error }, 400);
    rows = await runQuery(capRows(v.sql, limit || 100000), {});
  } else if (source === 'growth_top_funds') {
    const q = Q.largestFundsAum((body.groupBy as string) || 'fund', body.date as string, body.excludeFunds as string[], Q.normalizeUserFilter(body.userFilter));
    rows = (await runQuery(q.sql, q.params)).map(({ is_total: _t, ...r }) => r);
  } else if (source === 'transactions') {
    const filters = (body.filters as Record<string, unknown>) || {};
    const q = Q.transactions({ ...filters, limit: limit || 100000, offset: 0 } as Q.TransactionsArgs);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'churn_risk') {
    const r = await ML.churnPredictions(limit || 5000);
    rows = r.top;
  } else if (source === 'aum_history') {
    const q = Q.aumHistory(body.from as string, body.to as string, body.granularity as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'revenue_trend') {
    const q = Q.revenueTrend(body.from as string, body.to as string, body.granularity as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'revenue_trend_drill') {
    const q = Q.revenueTrendDrill(body.from as string, body.to as string, body.granularity as string, body.period as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'aum_history_drill') {
    const q = Q.aumHistoryDrill(body.start as string, body.end as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'top_investors') {
    const q = Q.topInvestors(body as { from?: string; to?: string; metric?: string; limit?: number; direction?: string });
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'product_performance') {
    const q = Q.productPerformance();
    rows = await runQuery(q.sql, q.params);
    pctCols = ['pct_change'];
  } else if (source === 'product_performance_detail') {
    const q = Q.productPerformanceDetail(body.asOf as string | undefined);
    const detail = sortExportRows(await runQuery(q.sql, q.params), body);
    if (format === 'xlsx') return xlsxMultiResponse(pivotPerformanceByType(detail), filename, username);
    if (format === 'pdf') {
      const buf = await fundPerformanceReport(pivotPerformanceByType(detail), { username });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    rows = detail;
  } else if (source === 'portfolio_full') {
    const userId = body.userId as string; const sid = body.sid as string;
    if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
    const date = body.date as string | undefined;
    const h = date ? Q.userHoldingsAsOf(sid, date) : Q.userHoldings(userId);
    const ccy = (body.ccy as string | undefined) || 'IDR';
    const fx = await fxInfo(body.date as string | undefined);
    const pq = Q.productPerformanceDetail();
    const [holdings, detail] = await Promise.all([
      runQuery(h.sql, h.params),
      runQuery(pq.sql, pq.params),
    ]);
    if (format === 'pdf') {
      const includePerformance = body.includePerformance !== false;
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      const perf = includePerformance ? pivotPerformanceByType(detail) : [];
      const buf = await portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy, fx });
      // Buffer (Node) satisfies BodyInit (a Uint8Array) at runtime, but the
      // two libraries' type declarations don't agree — wrap to satisfy both.
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    if (format === 'gsheet') {
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      return json(await sheetPortfolioReport({ contact, holdings }, { columns, username, mode: ccy, fx }));
    }
    const sheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
    if (format === 'xlsx') return xlsxMultiResponse(sheets, filename, username);
    rows = sheets[0].rows; // CSV has no sheets, holdings only
  } else if (source === 'portfolio_fix_full') {
    // Same as portfolio_full, sourced from portfolio_fix instead of
    // portfolio_with_code for the as-of-date snapshot (see userHoldingsAsOfFix).
    const userId = body.userId as string; const sid = body.sid as string;
    if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
    const date = body.date as string | undefined;
    const excludeFunds = body.excludeFunds as string[] | undefined;
    const h = date ? Q.userHoldingsAsOfFix(sid, date) : Q.userHoldings(userId);
    const ccy = (body.ccy as string | undefined) || 'IDR';
    const fx = await fxInfo(body.date as string | undefined);
    const pq = Q.productPerformanceDetail();
    const [holdingsRaw, detail] = await Promise.all([
      runQuery(h.sql, h.params),
      runQuery(pq.sql, pq.params),
    ]);
    // Client-side checklist for excluding dust/unwanted holdings (e.g. a
    // leftover 1-unit balance) from the export without hiding them on screen.
    const holdings = Array.isArray(excludeFunds) && excludeFunds.length
      ? holdingsRaw.filter((r) => !excludeFunds.includes(r.fund as string))
      : holdingsRaw;
    if (format === 'pdf') {
      const includePerformance = body.includePerformance !== false;
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      const perf = includePerformance ? pivotPerformanceByType(detail) : [];
      const buf = await portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy, fx });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    if (format === 'gsheet') {
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      return json(await sheetPortfolioReport({ contact, holdings }, { columns, username, mode: ccy, fx }));
    }
    const fixSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
    if (format === 'xlsx') return xlsxMultiResponse(fixSheets, filename, username);
    rows = fixSheets[0].rows; // CSV has no sheets, holdings only
  } else if (source === 'portfolio_tx_full') {
    // Same as portfolio_full, but holdings come from userHoldingsFromTx /
    // userHoldingsFromTxAsOf (avg_buy_price derived from the transaction ledger).
    const userId = body.userId as string;
    if (!userId) return json({ error: 'userId is required.' }, 400);
    const dateTx = body.date as string | undefined;
    const excludeFundsTx = body.excludeFunds as string[] | undefined;
    const h = dateTx ? Q.userHoldingsFromTxAsOf(userId, dateTx) : Q.userHoldingsFromTx(userId);
    const ccy = (body.ccy as string | undefined) || 'IDR';
    const fx = await fxInfo(body.date as string | undefined);
    const pq = Q.productPerformanceDetail();
    const [holdingsRawTx, detail] = await Promise.all([
      runQuery(h.sql, h.params),
      runQuery(pq.sql, pq.params),
    ]);
    const holdings = Array.isArray(excludeFundsTx) && excludeFundsTx.length
      ? holdingsRawTx.filter((r) => !excludeFundsTx.includes(r.fund as string))
      : holdingsRawTx;
    if (format === 'pdf') {
      const includePerformance = body.includePerformance !== false;
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      const perf = includePerformance ? pivotPerformanceByType(detail) : [];
      const buf = await portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy, fx });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    if (format === 'gsheet') {
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      return json(await sheetPortfolioReport({ contact, holdings }, { columns, username, mode: ccy, fx }));
    }
    const txSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
    if (format === 'xlsx') return xlsxMultiResponse(txSheets, filename, username);
    rows = txSheets[0].rows; // CSV has no sheets, holdings only
  } else if (source === 'portfolio_sinvest_full') {
    // Same as portfolio_tx_full, but holdings come from the custodian feed
    // (sinvestHoldings / sinvestHoldingsAsOf) instead of main.transactions.
    const userId = body.userId as string; const sid = body.sid as string;
    if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
    const dateSi = body.date as string | undefined;
    const excludeFundsSi = body.excludeFunds as string[] | undefined;
    const h = dateSi ? Q.sinvestHoldingsAsOf(sid, dateSi) : Q.sinvestHoldings(sid);
    const ccy = (body.ccy as string | undefined) || 'IDR';
    const fx = await fxInfo(body.date as string | undefined);
    const pq = Q.productPerformanceDetail();
    const [holdingsRawSi, detail] = await Promise.all([
      runQuery(h.sql, h.params),
      runQuery(pq.sql, pq.params),
    ]);
    const holdingsSi = Array.isArray(excludeFundsSi) && excludeFundsSi.length
      ? holdingsRawSi.filter((r) => !excludeFundsSi.includes(r.fund as string))
      : holdingsRawSi;
    if (format === 'pdf') {
      const includePerformance = body.includePerformance !== false;
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      const perf = includePerformance ? pivotPerformanceByType(detail) : [];
      const buf = await portfolioReport({ contact, holdings: holdingsSi }, perf, { columns, username, mode: ccy, fx });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    if (format === 'gsheet') {
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      return json(await sheetPortfolioReport({ contact, holdings: holdingsSi }, { columns, username, mode: ccy, fx }));
    }
    const siSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdingsSi, ccy, fx) }, ...pivotPerformanceByType(detail)];
    if (format === 'xlsx') return xlsxMultiResponse(siSheets, filename, username);
    rows = siSheets[0].rows; // CSV has no sheets, holdings only
  } else if (source === 'portfolio_explorer_full') {
    // Same shape/columns as portfolio_full, sourced from goal_snapshots as of
    // a given date instead of the live portfolios/bonus_portfolios tables —
    // always merged across goals, never split by goal, even in the preview
    // that split is a preview-only view.
    const userId = body.userId as string;
    if (!userId) return json({ error: 'userId is required.' }, 400);
    let asOfDate = body.date as string | undefined;
    if (!asOfDate) {
      const d = Q.goalLatestSnapshotDate(userId);
      const [row] = await runQuery(d.sql, d.params);
      asOfDate = row?.latest_date as string | undefined;
    }
    if (!asOfDate) return json({ error: 'No goal_snapshots found for this user.' }, 400);
    const h = Q.goalUserHoldings(userId, asOfDate);
    const ccy = (body.ccy as string | undefined) || 'IDR';
    const fx = await fxInfo(body.date as string | undefined);
    const pq = Q.productPerformanceDetail();
    const [holdings, detail] = await Promise.all([
      runQuery(h.sql, h.params),
      runQuery(pq.sql, pq.params),
    ]);
    if (format === 'pdf') {
      const includePerformance = body.includePerformance !== false;
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      const perf = includePerformance ? pivotPerformanceByType(detail) : [];
      const buf = await portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy, fx });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
    if (format === 'gsheet') {
      const columns = body.columns as string[] | undefined;
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      return json(await sheetPortfolioReport({ contact, holdings }, { columns, username, mode: ccy, fx }));
    }
    const sheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
    if (format === 'xlsx') return xlsxMultiResponse(sheets, filename, username);
    rows = sheets[0].rows; // CSV has no sheets, holdings only
  } else if (source === 'explore') {
    const dataset = body.dataset as string;
    const filters = (body.filters as Record<string, string>) || {};
    const built = EX.buildExplore(dataset, { ...filters, limit: String(limit || 100000), offset: '0' });
    rows = await runQuery(built.sql, built.params);
    const rename = EX.exportRename(dataset);
    if (rename) rows = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [rename[k] || k, v])));
  } else if (source === 'campaigns_performance') {
    const q = Q.campaignPerformance(limit || 1000);
    rows = await runQuery(q.sql, q.params);
    pctCols = ['redemption_pct'];
  } else if (source === 'switching_pairs') {
    const q = Q.switchingTopPairs(limit || 1000);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'referrals_top') {
    const q = Q.topReferrers(limit || 1000);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'reconciliation') {
    const q = Q.reconciliationDaily(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'revenue_detail' || source === 'revenue_v2_detail') {
    const q = source === 'revenue_detail'
      ? Q.revenueDetail(body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string)
      : Q.revenueV2Detail(body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string);
    const detail = await runQuery(q.sql, q.params);
    const splitBy = body.splitBy as string | undefined; // 'fund' | 'mi' | undefined, xlsx only, one sheet per value
    if (format === 'xlsx' && (splitBy === 'fund' || splitBy === 'mi')) {
      return xlsxMultiResponse(splitRowsBySheet(sortExportRows(detail, body), splitBy === 'fund' ? 'fund_name' : 'mi_name'), filename, username);
    }
    rows = detail;
  } else if (source === 'revenue_summary') {
    const q = Q.revenueMonthlySummary(body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'revenue_v2_summary') {
    const q = Q.revenueV2MonthlySummary(body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'user_lifetime_users') {
    const q = Q.userLifetimeUsers(body.from as string, body.to as string, body.fund as string, body.mi as string, body.sid as string, limit || 100000);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'user_lifetime_summary') {
    const q = Q.userLifetimeSummary(body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'user_lifetime_detail') {
    const sid = body.sid as string;
    if (!sid) return json({ error: 'sid is required.' }, 400);
    const q = Q.userLifetimeDetail(sid, body.from as string, body.to as string, body.granularity as string, body.fund as string, body.mi as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'campaign_revenue_detail') {
    const q = Q.campaignRevenueDetail(body.from as string, body.to as string, body.granularity as string, body.promo as string);
    const detail = await runQuery(q.sql, q.params);
    if (format === 'xlsx' && body.splitBy === 'promo') {
      return xlsxMultiResponse(splitRowsBySheet(sortExportRows(detail, body), 'promo_code'), filename, username);
    }
    rows = detail;
  } else if (source === 'campaign_revenue_campaigns') {
    const q = Q.campaignRevenueByCampaign(body.from as string, body.to as string, body.promo as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'campaign_revenue_summary') {
    const q = Q.campaignRevenueSummary(body.from as string, body.to as string, body.granularity as string, body.promo as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'remisier_revenue_detail' || source === 'remisier_revenue_summary') {
    const code = body.code as string;
    if (!code) return json({ error: 'code is required.' }, 400);
    const portion = Number(body.portion) || 0;
    const args = [body.field as string, code, body.from as string, body.to as string, body.granularity as string, portion] as const;
    const q = source === 'remisier_revenue_detail' ? Q.remisierRevenueDetail(...args) : Q.remisierRevenueSummary(...args);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'remisier_revenue_pwc_detail' || source === 'remisier_revenue_pwc_summary') {
    const code = body.code as string;
    if (!code) return json({ error: 'code is required.' }, 400);
    const portion = Number(body.portion) || 0;
    const args = [body.field as string, code, body.from as string, body.to as string, body.granularity as string, portion] as const;
    const q = source === 'remisier_revenue_pwc_detail' ? Q.remisierRevenuePwcDetail(...args) : Q.remisierRevenuePwcSummary(...args);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'remisier_transactions') {
    const referrerCodes = (body.referrerCodes as string[]) || [];
    const salesCodes = (body.salesCodes as string[]) || [];
    if (!referrerCodes.length && !salesCodes.length) return json({ error: 'At least one referrer_code or sales_code is required.' }, 400);
    const q = Q.remisierTransactions({ referrerCodes, salesCodes, type: body.type as string, status: body.status as string, from: body.from as string, to: body.to as string, limit: limit || 100000, offset: 0, sort: body.sort as string, dir: body.dir as string, amountMin: body.amountMin as string, amountMax: body.amountMax as string, currency: body.currency as string });
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'sinvest_transactions') {
    const q = Q.sinvestTransactions({ from: body.from as string, to: body.to as string, type: body.type as string, sid: body.sid as string, search: body.search as string, limit: limit || 100000, offset: 0, sort: body.sort as string, dir: body.dir as string, amountMin: body.amountMin as string, amountMax: body.amountMax as string });
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'users_transactions') {
    const searchQ = body.q as string;
    const fundName = body.fundName as string;
    const promo = body.promo as string;
    const q = Q.usersTransactions({ q: searchQ, type: body.type as string, status: body.status as string, fundId: body.fundId as string, fundName, promo, from: body.from as string, to: body.to as string, limit: limit || (format === 'pdf' ? PDF_MAX_ROWS + 1 : 100000), offset: 0, sort: body.sort as string, dir: body.dir as string, amountMin: body.amountMin as string, amountMax: body.amountMax as string, currency: body.currency as string });
    rows = await runQuery(q.sql, q.params);
    if (format === 'pdf') {
      if (rows.length > PDF_MAX_ROWS) return json({ error: `Too many rows for a PDF (over ${PDF_MAX_ROWS}). Narrow the filters or date range, or use CSV/Excel.` }, 400);
      const label = [searchQ, fundName && `fund ${fundName}`, promo && `promo ${promo}`].filter(Boolean).join(', ')
        || ['all investors', body.type, body.from && body.to ? `${body.from} to ${body.to}` : body.from ? `from ${body.from}` : body.to ? `until ${body.to}` : ''].filter(Boolean).join(', ');
      const buf = await usersTransactionsReport(rows, { username, query: label });
      return new Response(new Uint8Array(buf), {
        headers: {
          'content-type': 'application/pdf',
          'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
        },
      });
    }
  } else if (source === 'event_code_transactions') {
    const codes = (body.codes as string[]) || [];
    if (!codes.length) return json({ error: 'At least one code is required.' }, 400);
    const field = body.field as string;
    const referrerCodes = field === 'referrer_code' ? codes : [];
    const salesCodes = field === 'referrer_code' ? [] : codes;
    const q = Q.remisierTransactions({ referrerCodes, salesCodes, type: body.type as string, status: body.status as string, from: body.from as string, to: body.to as string, limit: limit || 100000, offset: 0, sort: body.sort as string, dir: body.dir as string, amountMin: body.amountMin as string, amountMax: body.amountMax as string, currency: body.currency as string });
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'hnwi_total') {
    if (!body.date) return json({ error: 'date is required.' }, 400);
    const q = Q.hnwiTotal(body.date as string, body.minAum as string, body.maxAum as string, (limit as number) || 5000);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'hnwi_by_fund') {
    if (!body.date) return json({ error: 'date is required.' }, 400);
    const q = Q.hnwiByFund(body.date as string, body.minAum as string, body.maxAum as string, body.minFundAum as string, body.maxFundAum as string, (limit as number) || 20000);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'dormant_conversion_summary') {
    const q = Q.dormantConversionSummary();
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'dormant_repeat_buyers') {
    const q = Q.dormantRepeatBuyers();
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'dormant_time_to_convert') {
    const q = Q.dormantTimeToConvert();
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'kalcer_ambassador_summary') {
    if (!body.date) return json({ error: 'date is required.' }, 400);
    const q = Q.kalcerAmbassadorSummary(body.date as string, body.q as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'kalcer_referral_detail') {
    if (!body.date) return json({ error: 'date is required.' }, 400);
    const q = Q.kalcerReferralDetail(body.date as string, body.q as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'push_by_campaign') {
    const q = Q.pushByCampaign(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'push_by_platform') {
    const q = Q.pushByPlatform(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'marketing_funnel') {
    const q = Q.marketingFunnelByChannel(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'app_crash_issues') {
    const q = Q.appCrashIssues(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'app_perf_traces') {
    const q = Q.appPerfTraces(body.from as string, body.to as string);
    rows = await runQuery(q.sql, q.params);
  } else if (source === 'referral_program_detail' || source === 'referral_program_alt_detail') {
    const q = Q.referralProgramDetail(body.from as string, body.to as string, source === 'referral_program_alt_detail' ? 'verified_at' : 'created_at');
    rows = computeReferralEligibility(await runQuery(q.sql, q.params));
  } else if (source === 'referral_program_invited' || source === 'referral_program_alt_invited') {
    const q = Q.referralInvitedUsers(body.from as string, body.to as string, source === 'referral_program_alt_invited');
    rows = await runQuery(q.sql, q.params);
  } else {
    return json({ error: 'Unknown export source.' }, 400);
  }

  rows = sortExportRows(rows, body); // the table's on-screen sort, if any
  if (format === 'xlsx') return xlsxResponse(rows, filename, username, pctCols);
  if (format === 'txt') return txtResponse(rows, filename, username);
  return csvResponse(rows, filename, username);
});

// Bulk export (Portfolio tabs): same 5 portfolio sources as /api/export
// above, combined across a list of investors instead of just one — CSV rows
// tagged with SID/name, XLSX one sheet per investor, PDF one document with
// one page per investor. "Separate files" mode needs no server support: the
// frontend just calls /api/export once per investor, like clicking Export
// N times, so it isn't handled here. Mirrors server/app.js's /api/export/batch.
type BatchUser = { userId: string; sid?: string; date?: string };
const BATCH_HOLDINGS_QUERY: Record<string, (u: BatchUser) => Q.Query> = {
  portfolio_full: (u) => (u.date ? Q.userHoldingsAsOf(u.sid!, u.date) : Q.userHoldings(u.userId)),
  portfolio_fix_full: (u) => (u.date ? Q.userHoldingsAsOfFix(u.sid!, u.date) : Q.userHoldings(u.userId)),
  portfolio_tx_full: (u) => (u.date ? Q.userHoldingsFromTxAsOf(u.userId, u.date) : Q.userHoldingsFromTx(u.userId)),
  portfolio_sinvest_full: (u) => (u.date ? Q.sinvestHoldingsAsOf(u.sid!, u.date) : Q.sinvestHoldings(u.sid!)),
};
const BATCH_MAX_USERS = 50;
type BatchEntry = { contact: Record<string, unknown>; holdings: Record<string, unknown>[] };
// Shared by /api/export/batch and /api/portfolio/bulk-summary below — both
// need the same {contact, holdings} per investor, just rendered differently
// (a file vs. an aggregated JSON preview).
async function fetchBatchEntries(source: string, users: BatchUser[]): Promise<BatchEntry[]> {
  const validUsers = users.filter((u) => u.userId);
  const c = Q.userContactBatch(validUsers.map((u) => u.userId));
  const [contactRows, holdingsResults] = await Promise.all([
    runQuery(c.sql, c.params, { redact: false }),
    Promise.all(validUsers.map(async (u): Promise<Record<string, unknown>[] | null> => {
      if (source === 'portfolio_explorer_full') {
        let asOfDate = u.date;
        if (!asOfDate) {
          const d = Q.goalLatestSnapshotDate(u.userId);
          const [row] = await runQuery(d.sql, d.params);
          asOfDate = row?.latest_date as string | undefined;
        }
        if (!asOfDate) return null; // no goal_snapshots for this investor, skip rather than fail the whole batch
        const h = Q.goalUserHoldings(u.userId, asOfDate);
        return runQuery(h.sql, h.params);
      }
      const h = BATCH_HOLDINGS_QUERY[source](u);
      return runQuery(h.sql, h.params);
    })),
  ]);
  const contactByUserId = new Map(contactRows.map((row: Record<string, unknown>) => [row.user_id, row]));
  const entries: BatchEntry[] = [];
  validUsers.forEach((u, i) => {
    const holdings = holdingsResults[i];
    if (holdings === null) return;
    entries.push({ contact: contactByUserId.get(u.userId) || { sid: u.sid, name: u.sid }, holdings });
  });
  return entries;
}
// Common validation for both batch routes: unknown/unauthorized source,
// empty or oversized user list, or a source batch export doesn't support.
function validateBatchRequest(source: string, users: BatchUser[]): { tab?: string; error?: string; status?: number } {
  const tab = EXPORT_SOURCE_TAB[source];
  if (!tab) return { error: 'Unknown export source.', status: 400 };
  if (!users.length) return { error: 'users is required.', status: 400 };
  if (users.length > BATCH_MAX_USERS) return { error: `Pick ${BATCH_MAX_USERS} investors or fewer.`, status: 400 };
  if (source !== 'portfolio_explorer_full' && !BATCH_HOLDINGS_QUERY[source]) return { error: 'Not supported for this source.', status: 400 };
  return { tab };
}
on('POST', '/api/export/batch', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const source = body.source as string;
  const format = (body.format as string) || 'xlsx';
  const filename = (body.filename as string) || 'portfolio_batch';
  const users = (body.users as BatchUser[] | undefined) || [];
  const columns = body.columns as string[] | undefined;
  const v = validateBatchRequest(source, users);
  if (v.error) return json({ error: v.error }, v.status);
  if (!A.userCan(user, v.tab!)) return json({ error: 'You do not have access to this export.' }, 403);
  const username = user!.username;
  await A.logEvent(user!.id, username, 'export', `${source} batch (${format}) x${users.length} as "${filename}"`);

  const ccy = (body.ccy as string | undefined) || 'IDR';
  const [entries, fx] = await Promise.all([fetchBatchEntries(source, users), fxInfo(body.date as string | undefined)]);
  if (!entries.length) return json({ error: 'No exportable data found for the selected investors.' }, 400);

  // Portfolio-only, no fund-performance pages — same call as bulk export
  // makes for a single investor (see /api/export's portfolio_full etc.): a
  // list of investors' holdings, not a full fund-performance report.
  if (format === 'pdf') {
    const buf = await portfolioReportBatch(entries, [], { columns, username, mode: ccy, fx });
    return new Response(new Uint8Array(buf), {
      headers: {
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="${filenameWithUser(filename, username)}.pdf"`,
      },
    });
  }
  if (format === 'xlsx') {
    const seen = new Set<string>();
    const sheets = entries.map((e, i) => {
      let name = String(e.contact.sid || e.contact.name || `Investor ${i + 1}`).slice(0, 31);
      if (seen.has(name)) name = `${name.slice(0, 27)}(${i + 1})`;
      seen.add(name);
      return { name, rows: portfolioSheetRows(e.holdings, ccy, fx) };
    });
    return xlsxMultiResponse(sheets, filename, username);
  }
  const rows = entries.flatMap((e) => portfolioSheetRows(e.holdings, ccy, fx).map((row) => ({ SID: e.contact.sid, Name: e.contact.name, ...row })));
  return csvResponse(rows, filename, username);
});

// Bulk export "Preview summary": same investor list as the batch export
// above, aggregated instead of written to a file — total AUM, holdings summed
// by fund, and each investor's own AUM — so an admin can sanity-check a
// selection before spending an export on it.
on('POST', '/api/portfolio/bulk-summary', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const source = body.source as string;
  const users = (body.users as BatchUser[] | undefined) || [];
  const v = validateBatchRequest(source, users);
  if (v.error) return json({ error: v.error }, v.status);
  if (!A.userCan(user, v.tab!)) return json({ error: 'You do not have access to this section.' }, 403);
  const entries = await fetchBatchEntries(source, users);
  if (!entries.length) return json({ error: 'No holdings data found for the selected investors.' }, 400);
  return json(aggregateBulkHoldings(entries));
});

// Send statement preview: same holdings/transactions the PDFs would
// contain, as JSON, so the admin can sanity-check before sending. Reuses
// the exact query builders /api/statement/email attaches as PDFs.
on('GET', '/api/statement/preview', requireTab('send-statement', async (_req, _params, url) => {
  const userId = qp(url, 'userId'); const sid = qp(url, 'sid');
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  const sendPortfolio = qp(url, 'sendPortfolio') === 'true';
  const portfolioDate = qp(url, 'portfolioDate');
  const sendStatement = qp(url, 'sendStatement') === 'true';
  const statementMonth = qp(url, 'statementMonth');
  const result: { holdings?: Record<string, unknown>[]; transactions?: Record<string, unknown>[] } = {};
  if (sendPortfolio) {
    const h = portfolioDate ? Q.userHoldingsAsOfFix(sid, portfolioDate) : Q.userHoldings(userId);
    result.holdings = await runQuery(h.sql, h.params);
  }
  if (sendStatement) {
    const [year, month] = String(statementMonth || '').split('-').map(Number);
    if (!year || !month) return json({ error: 'statementMonth is required (YYYY-MM).' }, 400);
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const t = Q.userTransactions(userId, from, to);
    result.transactions = await runQuery(t.sql, t.params);
  }
  return json(result);
}));

// Send statement: email an investor their portfolio (holdings only, no
// fund performance) and/or their monthly transaction e-statement, as one
// or two PDF attachments.
on('POST', '/api/statement/email', requireTab('send-statement', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const userId = body.userId as string; const sid = body.sid as string;
  const sendPortfolio = body.sendPortfolio as boolean | undefined;
  const portfolioDate = body.portfolioDate as string | undefined;
  const sendStatement = body.sendStatement as boolean | undefined;
  const statementMonth = body.statementMonth as string | undefined;
  if (!userId || !sid) return json({ error: 'userId and sid are required.' }, 400);
  if (!sendPortfolio && !sendStatement) return json({ error: 'Pick at least one document to send.' }, 400);

  const username = user!.username;
  const c = Q.userContact(userId);
  const [contact] = await runQuery(c.sql, c.params, { redact: false });
  if (!contact?.email) return json({ error: 'This investor has no email on file.' }, 400);

  let attachments: { filename: string; content: Uint8Array }[];
  try {
    attachments = await buildStatementAttachments({ userId, sid, contact, sendPortfolio, portfolioDate, sendStatement, statementMonth, username });
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }

  const senderEmail = Deno.env.get('SMTP_FROM_STATEMENT') || 'estatement@sayakaya.id';
  await Mail.sendStatementEmail({
    to: contact.email as string,
    subject: body.subject as string | undefined,
    body: body.body as string | undefined,
    name: contact.name as string | undefined,
    attachments,
    from: senderEmail,
    log: {
      category: 'statement', source: 'manual', sentBy: username, userId, sid,
      description: `${statementDocsLabel({ sendPortfolio, portfolioDate, sendStatement, statementMonth })} for ${val(contact.name) || sid}`,
    },
  });
  const sent = [sendPortfolio && 'portfolio', sendStatement && 'tx-statement'].filter(Boolean).join('+');
  const recipient = `${val(contact.name) || sid} (SID ${sid}, ${contact.email})`;
  await A.logEvent(user!.id, username, 'email_pdf', `send-statement (${sent}) to ${recipient}`);
  return json({ ok: true, to: contact.email });
}));

// Send statement (batch): resolves a pasted list of emails/SIDs to
// investors, then sends each their own portfolio/e-statement — same
// subject/body, own PDFs and own birthdate-derived password. One email per
// recipient (Promise.allSettled, same convention as /api/fund-performance/email)
// so one bad recipient doesn't block the rest of the list.
on('POST', '/api/statement/email-batch', requireTab('send-statement', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const identifiers = body.identifiers as string[] | undefined;
  const sendPortfolio = body.sendPortfolio as boolean | undefined;
  const portfolioDate = body.portfolioDate as string | undefined;
  const sendStatement = body.sendStatement as boolean | undefined;
  const statementMonth = body.statementMonth as string | undefined;
  const subject = body.subject as string | undefined;
  const emailBody = body.body as string | undefined;

  const idList = [...new Set((Array.isArray(identifiers) ? identifiers : []).map((s) => String(s).trim()).filter(Boolean))];
  if (!idList.length) return json({ error: 'At least one email or SID is required.' }, 400);
  // The UI sends more than 10 through the queue; a direct call has no retry or timeout cover.
  if (idList.length > 50) return json({ error: 'At most 50 recipients per direct send. Use a scheduled or queued send for more.' }, 400);
  if (!sendPortfolio && !sendStatement) return json({ error: 'Pick at least one document to send.' }, 400);
  if (sendStatement && !/^\d{4}-\d{2}$/.test(statementMonth || '')) return json({ error: 'statementMonth is required (YYYY-MM).' }, 400);

  const username = user!.username;
  const r = Q.usersByIdentifiers(idList);
  const matches = await runQuery(r.sql, r.params, { redact: false });
  const byKey = new Map<string, Record<string, unknown>>();
  matches.forEach((m) => {
    const sid = val(m.sid) as string | null; const email = val(m.email) as string | null;
    if (sid) byKey.set(sid.toLowerCase(), m);
    if (email) byKey.set(email.toLowerCase(), m);
  });
  const notFound = idList.filter((id) => !byKey.has(id.toLowerCase()));
  // Same investor may have been pasted twice (SID and email both) — send once.
  const matched = [...new Map(idList.filter((id) => byKey.has(id.toLowerCase()))
    .map((id) => byKey.get(id.toLowerCase())!)
    .map((m) => [m.user_id as string, m] as const)).values()];
  // The exclusion list applies to batch sends too (a single send still goes out).
  const ex = await Sched.exclusionSet('statement');
  const onList = (m: Record<string, unknown>) => Sched.isExcluded(ex, { email: val(m.email), sid: val(m.sid) });
  const excluded = matched.filter(onList).map((m) => (val(m.sid) || val(m.email)) as string);
  const users = matched.filter((m) => !onList(m));

  const senderEmail = Deno.env.get('SMTP_FROM_STATEMENT') || 'estatement@sayakaya.id';
  const results = await Promise.allSettled(users.map(async (m) => {
    const userId = m.user_id as string; const sid = val(m.sid) as string;
    const c = Q.userContact(userId);
    const [contact] = await runQuery(c.sql, c.params, { redact: false });
    if (!contact?.email) throw new Error('no email on file');
    const attachments = await buildStatementAttachments({ userId, sid, contact, sendPortfolio, portfolioDate, sendStatement, statementMonth, username });
    await Mail.sendStatementEmail({
      to: contact.email as string, subject, body: emailBody, name: contact.name as string | undefined, attachments, from: senderEmail,
      log: {
        category: 'statement', source: 'batch', sentBy: username, userId, sid,
        description: `${statementDocsLabel({ sendPortfolio, portfolioDate, sendStatement, statementMonth })} for ${val(contact.name) || sid}`,
      },
    });
    return { sid, email: contact.email as string };
  }));

  const sent: { sid: string; email: string }[] = []; const failed: { sid: string; error: string }[] = [];
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') sent.push(result.value);
    else failed.push({ sid: val(users[i].sid) as string, error: (result.reason as Error).message });
  });

  const sentDesc = [sendPortfolio && 'portfolio', sendStatement && 'tx-statement'].filter(Boolean).join('+');
  await A.logEvent(user!.id, username, 'email_pdf',
    `send-statement batch (${sentDesc}) to ${sent.length} recipient(s)${failed.length ? `, ${failed.length} failed` : ''}${notFound.length ? `, not found: ${notFound.join(', ')}` : ''}${excluded.length ? `, excluded: ${excluded.join(', ')}` : ''}`);

  return json({ ok: true, sent, failed, notFound, excluded });
}));

// Send history for the Send Statement tab itself — not the superuser-only
// Activity log, so any user with access to this tab can see who sent what,
// to whom, and when (their own sends and everyone else's on this tool).
on('GET', '/api/statement/log', requireTab('send-statement', async () => {
  const rows = await A.listAuditLog({ action: 'email_pdf', limit: 100 });
  return json(rows);
}));

// Send fund performance: broadcast the Reksa Dana Update PDF to a
// picked/pasted list of email addresses — one email per recipient, so one
// bad address doesn't block the rest of the list. Separate tool from Send
// statement, which is scoped to a single investor's own documents.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
on('POST', '/api/fund-performance/email', requireTab('send-fund-performance', async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const toRaw = body.to as string[] | undefined;
  const listed = [...new Set((Array.isArray(toRaw) ? toRaw : []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  if (!listed.length) return json({ error: 'At least one recipient email is required.' }, 400);
  const bad = listed.find((e) => !EMAIL_RE.test(e));
  if (bad) return json({ error: `Invalid email address: ${bad}` }, 400);
  const ex = await Sched.exclusionSet('fund_performance');
  const excluded = listed.filter((e) => ex.has(e));
  const recipients = listed.filter((e) => !ex.has(e));
  if (!recipients.length) return json({ error: 'Everyone on this list is on the exclusion list.' }, 400);

  const username = user!.username;
  const asOf = body.asOf as string | undefined;
  const fundFilter = normalizeFundFilter(body.fundFilter);
  let buf: Uint8Array;
  try {
    buf = await buildFundPerformancePdf({ asOf, fundFilter, username });
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
  const attachments = [{ filename: `Reksa_Dana_Update${asOf ? `_${asOf}` : ''}.pdf`, content: buf }];

  const subject = body.subject as string | undefined;
  const emailBody = body.body as string | undefined;
  const senderEmail = Deno.env.get('SMTP_FROM_FUND_PERFORMANCE') || 'hi@sayakaya.id';
  const results = await Promise.allSettled(
    recipients.map((email) => Mail.sendStatementEmail({
      to: email, subject, body: emailBody, attachments, from: senderEmail,
      log: {
        category: 'fund_performance', source: recipients.length > 1 ? 'batch' : 'manual', sentBy: username,
        description: `Reksa Dana Update PDF${asOf ? ` as of ${asOf}` : ''} (${fundScopeLabel(fundFilter)})`,
      },
    })),
  );
  const sent: string[] = []; const failed: string[] = [];
  results.forEach((r, i) => (r.status === 'fulfilled' ? sent : failed).push(recipients[i]));

  await A.logEvent(user!.id, username, 'email_fund_performance',
    `fund-performance (${fundScopeLabel(fundFilter)}) to ${sent.length} recipient(s): ${sent.join(', ')}${failed.length ? `, failed: ${failed.join(', ')}` : ''}`);

  if (!sent.length) return json({ error: 'All sends failed. Check the SMTP configuration.' }, 502);
  return json({ ok: true, sent, failed, excluded });
}));

// Send history for this tab, same convention as /api/statement/log.
on('GET', '/api/fund-performance/log', requireTab('send-fund-performance', async () => {
  const rows = await A.listAuditLog({ action: 'email_fund_performance', limit: 100 });
  return json(rows);
}));

// Scheduled/automated sending
// Ported from server/app.js — see server/schedules.js / schedules.ts for the
// actual scheduling, OTP, and recipient-resolution logic. A schedule only
// ever gets created through the OTP request/confirm pair below; there's no
// direct "create" endpoint, by design.
const SCHEDULE_KIND_TAB: Record<string, string> = { statement: 'send-statement', fund_performance: 'send-fund-performance' };
// kind comes from the query string (GET) or the JSON body (POST) — read via
// a cloned Request so the real handler can still read the body itself
// afterwards (a Request's body stream can only be consumed once).
function requireScheduleKindTab(handler: Handler): Handler {
  return async (req, params, url, user) => {
    const kind = req.method === 'GET' ? qp(url, 'kind') : (await bodyOf(req.clone())).kind as string | undefined;
    const tab = kind ? SCHEDULE_KIND_TAB[kind] : undefined;
    if (!tab) return json({ error: 'kind must be "statement" or "fund_performance".' }, 400);
    if (!A.userCan(user, tab)) return json({ error: `You do not have access to this section (${tab}).` }, 403);
    return handler(req, params, url, user);
  };
}

on('POST', '/api/schedules/preview', requireScheduleKindTab(async (req) => {
  const body = await bodyOf(req);
  const { kind, recipientType, recipientEmail, recipientList } = body as { kind: string; recipientType: string; recipientEmail?: string; recipientList?: string[] };
  if (!recipientType) return json({ error: 'recipientType is required.' }, 400);
  return json(await Sched.previewRecipientCount({ kind, recipientType, recipientEmail, recipientList }));
}));

// Validates the config and emails a 6-digit code to the confirmation
// email. Nothing is scheduled yet — the full config is held in
// dashboard_schedule_otps until confirmed (or it expires in 10 minutes).
on('POST', '/api/schedules/otp/request', requireScheduleKindTab(async (req, _params, _url, user) => {
  const b = await bodyOf(req);
  const kind = b.kind as string;
  const recipientType = b.recipientType as string | undefined;
  const sendPortfolio = b.sendPortfolio as boolean | undefined;
  const sendStatement = b.sendStatement as boolean | undefined;
  const frequency = b.frequency as string | undefined;
  // A group send from Batch send (frequency 'once') keeps the form's month / NAV date.
  const once = frequency === 'once';
  const statementMonth = once && b.statementMonth ? String(b.statementMonth) : null;
  const navAsOf = once && b.navAsOf ? String(b.navAsOf) : null;
  if (!recipientType) return json({ error: 'recipientType is required.' }, 400);
  if (!frequency) return json({ error: 'frequency is required.' }, 400);
  if (statementMonth && !/^\d{4}-\d{2}$/.test(statementMonth)) return json({ error: 'statementMonth must be YYYY-MM.' }, 400);
  if (navAsOf && !/^\d{4}-\d{2}-\d{2}$/.test(navAsOf)) return json({ error: 'navAsOf must be YYYY-MM-DD.' }, 400);
  if (kind === 'statement' && !sendPortfolio && !sendStatement) {
    return json({ error: 'Pick at least one document to send.' }, 400);
  }
  const spec = { kind, recipientType, recipientEmail: b.recipientEmail as string | undefined, recipientList: b.recipientList as string[] | undefined };
  const { count } = await Sched.previewRecipientCount(spec);
  if (!count) return json({ error: 'No recipients matched, nothing would be sent.' }, 400);

  const otpId = await Sched.requestOtp({
    kind, recipientType, recipientEmail: b.recipientEmail, recipientList: b.recipientList,
    sendPortfolio, sendStatement, subject: b.subject, body: b.body,
    fundFilter: kind === 'fund_performance' ? normalizeFundFilter(b.fundFilter) : null,
    frequency, dayOfWeek: b.dayOfWeek, dayOfMonth: b.dayOfMonth, runTime: b.runTime,
    endDate: once ? null : b.endDate, confirmationEmail: b.confirmationEmail,
    statementMonth, navAsOf, userId: user!.id, username: user!.username,
  });
  return json({ ok: true, otpId, recipientCount: count });
}));

// Verifying the code here is what actually creates the schedule.
on('POST', '/api/schedules/otp/confirm', requireAnyTab(['send-statement', 'send-fund-performance'], async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const otpId = body.otpId as string | undefined;
  const code = body.code as string | undefined;
  if (!otpId || !code) return json({ error: 'otpId and code are required.' }, 400);
  const job = await Sched.confirmOtp(otpId, code);
  await A.logEvent(user!.id, user!.username, 'schedule_create',
    `created ${job.kind} schedule (${job.frequency}) to ${job.recipient_type}, confirmed via ${job.confirmation_email}`);
  return json({ ok: true, job });
}));

on('GET', '/api/schedules', requireScheduleKindTab(async (_req, _params, url) => {
  return json(await Sched.listJobs(qp(url, 'kind') as string));
}));

// Per-recipient breakdown of one schedule: one row per unique recipient
// (most recent send, plus a sent/failed count across every run — see the
// collapse below), and — for recipients resolved to a known investor
// (recipient_user_id set) — whether they currently hold any portfolio and
// whether they transacted last calendar month. Recipients added via a
// plain email list for Send fund performance never resolve to a user, so
// those two columns come back null for them (not false — "unknown", not
// "no"). Before the first run (queue empty), falls back to a live preview
// of who *would* be resolved — response carries `preview: true` so the UI
// can label it accordingly.
on('GET', '/api/schedules/:id/detail', requireAnyTab(['send-statement', 'send-fund-performance'], async (_req, params) => {
  const job = await Sched.getJob(params.id);
  if (!job) return json({ error: 'Schedule not found.' }, 404);
  // deno-lint-ignore no-explicit-any
  let queue: any[] = await Sched.listQueue(params.id);

  let preview = false;
  if (!queue.length) {
    const { recipients: resolved } = await Sched.resolveSendable({
      kind: job.kind, recipientType: job.recipient_type,
      recipientEmail: job.recipient_email ?? undefined, recipientList: job.recipient_list ?? undefined,
    });
    queue = resolved.map((r) => ({ recipient_email: r.email, recipient_user_id: r.userId, recipient_sid: r.sid, status: null, error: null, processed_at: null }));
    preview = true;
  }

  // Recurring schedules create a fresh queue row per recipient every run, so
  // a job that's fired for a year could have hundreds of rows per person.
  // Collapse to one row per recipient — most recent send — with a rollup of
  // how many times it's gone out, instead of a growing, unreadable
  // per-occurrence log.
  // deno-lint-ignore no-explicit-any
  const groups = new Map<string, any[]>();
  for (const r of queue) {
    const key = r.recipient_email || r.recipient_user_id || r.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(r);
  }
  queue = [...groups.values()].map((rows) => ({
    ...rows[0], // listQueue orders created_at desc, so rows[0] is the latest
    sent_count: rows.filter((x) => x.status === 'sent').length,
    failed_count: rows.filter((x) => x.status === 'failed').length,
  }));

  const userIds = [...new Set(queue.map((r) => r.recipient_user_id).filter(Boolean))] as string[];
  // deno-lint-ignore no-explicit-any
  let recapByUser: Record<string, any> = {};
  if (userIds.length) {
    const [year, month] = previousMonthYYYYMM().split('-').map(Number);
    const from = `${year}-${String(month).padStart(2, '0')}-01`;
    const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    const q = Q.scheduleRecipientRecap(userIds, from, to);
    const rows = await runQuery(q.sql, q.params);
    recapByUser = Object.fromEntries(rows.map((r) => [r.user_id as string, r]));
  }

  const recipients = queue.map((r) => {
    const recap = r.recipient_user_id ? recapByUser[r.recipient_user_id] : null;
    return {
      email: r.recipient_email,
      sid: r.recipient_sid || (recap && val(recap.sid as string | undefined)) || null,
      name: recap ? val(recap.name as string | undefined) : null,
      status: r.status,
      error: r.error,
      processed_at: r.processed_at,
      sent_count: r.sent_count,
      failed_count: r.failed_count,
      has_portfolio: recap ? recap.has_portfolio : null,
      had_transaction_last_month: recap ? recap.had_transaction_last_month : null,
    };
  });
  return json({ job, recipients, preview });
}));

on('PATCH', '/api/schedules/:id', requireAnyTab(['send-statement', 'send-fund-performance'], async (req, params, _url, user) => {
  const body = await bodyOf(req);
  const status = body.status as string;
  if (status !== 'active' && status !== 'paused') return json({ error: 'status must be "active" or "paused".' }, 400);
  const job = await Sched.getJob(params.id);
  if (!job) return json({ error: 'Schedule not found.' }, 404);
  if (!A.userCan(user, SCHEDULE_KIND_TAB[job.kind])) return json({ error: 'You do not have access to this schedule kind.' }, 403);
  const updated = status === 'active' ? await Sched.resumeJob(params.id) : await Sched.setJobStatus(params.id, status);
  await A.logEvent(user!.id, user!.username, 'schedule_update', `${status === 'paused' ? 'paused' : 'resumed'} ${job.kind} schedule ${job.id}`);
  return json({ ok: true, job: updated });
}));

// Exclusion list (both Send tabs share it)
const EXCLUSION_SCOPES = ['all', 'statement', 'fund_performance'];
on('GET', '/api/send-exclusions', requireAnyTab(['send-statement', 'send-fund-performance'], async () => {
  return json(await Sched.listExclusions());
}));

// identifiers: emails and/or SIDs. Each is looked up in BigQuery so the list
// shows who it is; an email that is no investor is kept as is, an unknown SID
// is refused.
on('POST', '/api/send-exclusions', requireAnyTab(['send-statement', 'send-fund-performance'], async (req, _params, _url, user) => {
  const body = await bodyOf(req);
  const identifiers = Array.isArray(body.identifiers) ? (body.identifiers as string[]) : [];
  const scope = String(body.scope || 'all');
  const reason = String(body.reason || '').trim().slice(0, 300) || null;
  if (!EXCLUSION_SCOPES.includes(scope)) return json({ error: 'scope must be all, statement, or fund_performance.' }, 400);
  if (!identifiers.length) return json({ error: 'Add at least one email or SID.' }, 400);
  if (identifiers.length > 1000) return json({ error: 'At most 1,000 at a time.' }, 400);
  const { entries, invalid } = await Sched.exclusionEntries(identifiers);
  const added = entries.length ? await Sched.addExclusions(entries, scope, reason, user!.username) : [];
  if (added.length) {
    await A.logEvent(user!.id, user!.username, 'exclusion_add',
      `excluded from ${scope}: ${added.map((e) => e.sid || e.email || e.identifier).join(', ')}${reason ? ` (${reason})` : ''}`);
  }
  return json({ ok: true, added: added.length, invalid });
}));

on('DELETE', '/api/send-exclusions/:id', requireAnyTab(['send-statement', 'send-fund-performance'], async (_req, params, _url, user) => {
  const removed = await Sched.removeExclusion(params.id);
  if (!removed) return json({ error: 'Not on the exclusion list.' }, 404);
  await A.logEvent(user!.id, user!.username, 'exclusion_remove', `removed from the exclusion list: ${removed.sid || removed.email || removed.identifier}`);
  return json({ ok: true });
}));

on('DELETE', '/api/schedules/:id', requireAnyTab(['send-statement', 'send-fund-performance'], async (_req, params, _url, user) => {
  const job = await Sched.getJob(params.id);
  if (!job) return json({ error: 'Schedule not found.' }, 404);
  if (!A.userCan(user, SCHEDULE_KIND_TAB[job.kind])) return json({ error: 'You do not have access to this schedule kind.' }, 403);
  await Sched.deleteJob(params.id);
  await A.logEvent(user!.id, user!.username, 'schedule_delete', `deleted ${job.kind} schedule ${job.id}`);
  return json({ ok: true });
}));

// Email recap: every email this app sends (email-log.ts) and the
// delivery/open/click events SES reports back for it
on('GET', '/api/email-recap/summary', requireTab('email-recap', async (_req, _params, url) => {
  const from = qp(url, 'from'); const to = qp(url, 'to');
  if (!from || !to) return json({ error: 'from and to are required.' }, 400);
  return json(await EmailLog.recap({ from, to, category: qp(url, 'category'), source: qp(url, 'source') }));
}));
on('GET', '/api/email-recap/log', requireTab('email-recap', async (_req, _params, url) => {
  return json(await EmailLog.list(Object.fromEntries(url.searchParams)));
}));
on('GET', '/api/email-recap/log/:id/events', requireTab('email-recap', async (_req, params) => {
  return json(await EmailLog.events(params.id));
}));

// SES -> SNS -> here. SNS can't send a Bearer token, so this is exempted
// from the session check below and checks a shared secret in the
// subscription URL instead (?key=SES_WEBHOOK_SECRET), like the cron routes.
// ponytail: URL secret only, add SNS message-signature verification if the URL ever leaks into a shared place.
on('POST', '/api/webhooks/ses', async (req, _params, url) => {
  const expected = Deno.env.get('SES_WEBHOOK_SECRET');
  if (!expected) return json({ error: 'SES_WEBHOOK_SECRET is not configured on the server.' }, 500);
  if (!EmailLog.secretMatches(url.searchParams.get('key'), expected)) return json({ error: 'Unauthorized.' }, 401);
  const r = await EmailLog.handleSnsMessage(await req.text());
  return json(r.body, r.status);
});

// Scheduled-send execution: invoked by an external scheduler on a timer
// (see server/schedules.js's header comment for the full rationale) — never
// by a dashboard session, so it's exempted from the Bearer-token check below
// and checks its own shared secret instead.
on('POST', '/api/cron/run-due-schedules', async (req) => {
  const expected = Deno.env.get('CRON_SECRET');
  if (!expected) return json({ error: 'CRON_SECRET is not configured on the server.' }, 500);
  if (!EmailLog.secretMatches(req.headers.get('x-cron-key'), expected)) return json({ error: 'Unauthorized.' }, 401);
  return json(await Sched.runDueJobs());
});

// Scheduled ML retraining: same external-scheduler shape as the cron
// route above (pg_cron job dashboard-retrain-models, monthly), just a
// different job. See server/ml-train.js's header comment for why.
on('POST', '/api/cron/retrain-models', async (req) => {
  const expected = Deno.env.get('CRON_SECRET');
  if (!expected) return json({ error: 'CRON_SECRET is not configured on the server.' }, 500);
  if (!EmailLog.secretMatches(req.headers.get('x-cron-key'), expected)) return json({ error: 'Unauthorized.' }, 401);
  const result = await MLTrain.retrainModels();
  const detail = result.steps.map((s) => `${s.step}: ${s.ok ? 'ok' : `failed (${s.error})`}`).join('; ');
  await A.logEvent(null, 'cron', 'ml_retrain', detail);
  return json(result);
});

// Serve
Deno.serve(async (req) => {
  const url = new URL(req.url);
  // Supabase prefixes its own function-routing path in front of ours
  // (e.g. /functions/v1/api/... ) — anchor on the first '/api/' segment so
  // this router doesn't need to know or care what that prefix looks like.
  const idx = url.pathname.indexOf('/api/');
  const pathname = idx >= 0 ? url.pathname.slice(idx) : url.pathname;

  if (req.method === 'OPTIONS') return withCors(new Response(null, { status: 204 }));

  // Per-user login (replaces the old shared APP_PASSWORD gate). Every route
  // except login + health requires a valid session token (Authorization:
  // Bearer <token>). user is always re-read live from dashboard_users — never
  // cached in the token — so a permission edit or account deletion takes
  // effect on the user's very next request, not just at their next login.
  let user: A.DashboardUser | null = null;
  const authExempt = pathname === '/api/health' || pathname === '/api/auth/login'
    || pathname === '/api/auth/forgot-password' || pathname === '/api/auth/reset-password'
    || pathname === '/api/cron/run-due-schedules' || pathname === '/api/cron/retrain-models'
    || pathname === '/api/webhooks/ses';
  if (!authExempt) {
    const authHeader = req.headers.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    try {
      user = await A.findUserByToken(token);
    } catch (err) {
      console.error('[auth]', (err as Error).message);
      return withCors(json({ error: 'Auth check failed.' }, 500));
    }
    if (!user) return withCors(json({ error: 'Unauthorized. Please log in.' }, 401));
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const match = r.pattern.exec({ pathname });
    if (!match) continue;
    try {
      const params = Object.fromEntries(
        Object.entries(match.pathname.groups).filter(([, v]) => v !== undefined),
      ) as Record<string, string>;
      // Label every BigQuery job with the dashboard user + route; label values allow [a-z0-9_-], 63 chars.
      const lab = (v: string) => v.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 63);
      // No user, no user label: anonymous jobs must not show up as a fake "cron" user in the Slack alerts.
      const labels: Record<string, string> = { dashboard_route: lab(`${req.method}_${r.pattern.pathname}`), dashboard_req: crypto.randomUUID().slice(0, 8) };
      if (user) labels.dashboard_user = lab((user.username || user.email || '').toLowerCase());
      // Handlers log feature use themselves (view_portfolio, export, ...); no generic per-request audit rows.
      const res = await bqLabels.run(labels, () => Promise.resolve(r.handler(req, params, url, user)));
      return withCors(res);
    } catch (err) {
      console.error(`[${req.method} ${pathname}]`, (err as Error).message);
      // BigQuery/Supabase messages carry project, table and SQL text. Only the
      // SQL lab and Ask need them, to fix a query; everything else gets a generic line.
      return withCors(json({ error: (err as { expose?: boolean }).expose || /^\/api\/(sql|ask|ai)/.test(pathname) ? (err as Error).message || 'Query failed.' : 'Request failed. Try again, or check the server log.' }, 500));
    }
  }
  return withCors(json({ error: 'Not found' }, 404));
});
