'use strict';

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');

const {
  runQuery, dryRun, validateAdHoc, capRows, PROJECT_ID, MAX_BYTES_BILLED, bqLabels,
} = require('./bigquery');
const crypto = require('crypto');
const Q = require('./queries');
const { toCsv, toTxt, toXlsxBuffer, toXlsxMultiSheet } = require('./export');
const { ask, askEnabled, TABLES, suggestChart, explainResult } = require('./ask');
const Insights = require('./insights');
const EX = require('./explore');
const ML = require('./ml');
const MLTrain = require('./ml-train');
const PDF = require('./pdf');
// A PDF is built in memory page by page; a year of transactions is thousands
// of pages and exhausts the function, so it is capped (CSV/Excel are not).
const PDF_MAX_ROWS = 5000;
const SHEETS = require('./sheets');
const Mail = require('./mail');
const Auth = require('./auth');
const Sched = require('./schedules');
const {
  pivotPerformanceByType, normalizeFundFilter, fundScopeLabel, statementDocsLabel, buildFundPerformancePdf, buildStatementAttachments, aggregateBulkHoldings, previousMonthYYYYMM,
  sortExportRows,
} = require('./report-helpers');
const EmailLog = require('./email-log');

// Every export `source` maps to exactly one tab, so a single permission check
// at the top of /api/export covers all of them (see requireTab below for the
// equivalent per-route check used everywhere else).
const EXPORT_SOURCE_TAB = {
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
};

// Splits flat detail rows into one worksheet per distinct value of keyField —
// used for the revenue exports' "one sheet per fund/MI" option.
function splitRowsBySheet(rows, keyField) {
  const groups = {};
  for (const r of rows) {
    const key = r[keyField] || '(none)';
    (groups[key] = groups[key] || []).push(r);
  }
  return Object.keys(groups).sort().map((name) => ({ name, rows: groups[name] }));
}

// Referral program eligibility
// Turns Q.referralProgramDetail()'s raw holding numbers into the T&C's
// verdict. Precedence: any hard-fail (KYC, redeemed, no snapshot ever found)
// wins over "still pending" over "eligible" — a row never both.
const REFERRAL_HOLD_DAYS = 30;
const REFERRAL_SNAPSHOT_LAG_DAYS = 7; // observed lag from tx_date to first portfolio_fix snapshot ranges 1-7 days (weekends/custodian delay); give it slack before assuming "never snapshotted" means fully redeemed.
function computeReferralEligibility(rows) {
  return rows.map((r) => {
    const reasons = [];
    let hardFail = false;
    let pending = false;
    if (PDF.val(r.invitee_verification) !== 'verified') { reasons.push('Invitee not KYC-verified'); hardFail = true; }
    if (PDF.val(r.inviter_verification) !== 'verified') { reasons.push('Inviter not KYC-verified'); hardFail = true; }

    const daysHeld = Number(PDF.val(r.days_held));
    const baseline = r.baseline_unit == null ? null : Number(PDF.val(r.baseline_unit));
    const minUnit = r.min_unit_in_window == null ? null : Number(PDF.val(r.min_unit_in_window));

    if (baseline == null) {
      if (daysHeld > REFERRAL_SNAPSHOT_LAG_DAYS) {
        reasons.push('No holding snapshot ever found, likely fully redeemed before the first daily snapshot (needs manual review)');
        hardFail = true;
      } else {
        reasons.push('Holding snapshot not available yet (portfolio_fix updates about a day behind)');
        pending = true;
      }
    } else if (minUnit < baseline) {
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

// Friendly column names for the "Portfolio" sheet in the combined export.
// USD/IDR used by the portfolio exports: T-1 rate (day before the portfolio date: `date`, default yesterday), forward-filled.
async function fxInfo(date) {
  const d = date || new Date(Date.now() - 864e5).toLocaleDateString('sv', { timeZone: 'Asia/Jakarta' }); // live = yesterday's portfolio
  const [r] = await runQuery('SELECT rate, rate_date FROM `sayakaya.main.fx_rates` WHERE rate_date <= DATE_SUB(CAST(@d AS DATE), INTERVAL 1 DAY) ORDER BY rate_date DESC LIMIT 1', { d });
  return r ? { rate: Number(r.rate), date: PDF.val(r.rate_date) } : null;
}

function portfolioSheetRows(rows, mode, fx) {
  return PDF.convertHoldings(rows, mode, fx?.rate).map((h) => ({
    Fund: h.fund, Type: h.fund_type,
    'Unit Balance': h.unit, 'Average NAV': h.avg_buy_price, 'Close NAV': h.nav,
    'Fund Value': h.fund_value, 'Market Value': h.value,
    'Unrealized Gain/Loss': h.gain_loss, '%': h.gain_pct, Opened: h.opened_at,
    Currency: h.displayCcy,
  }));
}

/**
 * Build the Express app.
 * @param {object} opts
 * @param {boolean} opts.serveStatic  Serve the /public frontend + SPA fallback.
 *   true  → standalone server (local / Cloud Run / any Node host)
 *   false → API only (Netlify Functions; the CDN serves the frontend)
 */
function createApp({ serveStatic = true } = {}) {
  const app = express();
  // exposedHeaders: the export routes watermark the filename into
  // Content-Disposition, which browsers otherwise hide from cross-origin
  // fetch() responses (the GitHub Pages frontend calling this cross-origin).
  app.use(cors({ exposedHeaders: ['Content-Disposition'] }));
  app.use(express.json({ limit: '256kb' }));

  // Per-user login (replaces the old shared APP_PASSWORD gate)
  // Every /api/* route except login + health requires a valid session token
  // (Authorization: Bearer <token>). req.user is always re-read live from
  // dashboard_users on each request — never cached in the token — so a
  // permission edit or account deletion by a superuser takes effect on the
  // user's very next request, not just at their next login.
  app.use('/api', async (req, res, next) => {
    if (req.path === '/health' || req.path === '/auth/login'
      || req.path === '/auth/forgot-password' || req.path === '/auth/reset-password'
      || req.path === '/cron/run-due-schedules' || req.path === '/cron/retrain-models'
      || req.path === '/webhooks/ses') return next();
    try {
      const authHeader = req.get('authorization') || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
      const user = await Auth.findUserByToken(token);
      if (!user) return res.status(401).json({ error: 'Unauthorized. Please log in.' });
      req.user = user;
      // Label BigQuery jobs with user + route (mirrors supabase/functions/api/index.ts).
      const lab = (v) => String(v).toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 63);
      const labels = { dashboard_user: lab(user.username || user.email || 'unknown'), dashboard_route: lab(`${req.method}_${req.baseUrl}${req.path}`), dashboard_req: crypto.randomUUID().slice(0, 8) };
      return bqLabels.run(labels, next);
    } catch (err) {
      console.error('[auth]', err.message);
      res.status(500).json({ error: 'Auth check failed.' });
    }
  });

  const handler = (fn) => async (req, res) => {
    try {
      await fn(req, res);
    } catch (err) {
      console.error(`[${req.method} ${req.path}]`, err.message);
      // BigQuery/Supabase messages carry project, table and SQL text. Only the
      // SQL lab and Ask need them, to fix a query; everything else gets a generic line.
      res.status(500).json({ error: err.expose || /^\/api\/(sql|ask|ai)/.test(req.path) ? err.message || 'Query failed.' : 'Request failed. Try again, or check the server log.' });
    }
  };

  // Overview fund-filter dropdown: ?fundIds=1,2,3 -> ['1','2','3']. funds.id
  // is a STRING column in BigQuery, so these stay strings (see queries.js'
  // normalizeFundIds). Same shape as the ?excludeFunds= parsing used by
  // /api/funds/top below.
  const parseFundIds = (q) => (q ? String(q).split(',').map((s) => s.trim()).filter(Boolean) : []);

  // Per-tab access control — superusers always pass; everyone else needs the
  // tab in their allowed_tabs. Applied as Express middleware right after the
  // auth check above, so it always runs with req.user already set.
  const requireTab = (tab) => (req, res, next) => {
    if (Auth.userCan(req.user, tab)) return next();
    res.status(403).json({ error: `You do not have access to this section (${tab}).` });
  };

  const requireSuperuser = (req, res, next) => {
    if (req.user && req.user.is_superuser) return next();
    res.status(403).json({ error: 'Superuser access required.' });
  };

  // Auth: login/logout/me
  // Login is the one route not gated by the middleware above (it's how you
  // get a token in the first place).
  app.post('/api/auth/login', handler(async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: 'Username and password are required.' });
    if (Auth.tooManyAttempts(`login:${req.ip}:${String(username).toLowerCase()}`)) return res.status(429).json({ error: 'Too many attempts. Wait a minute and try again.' });
    const user = await Auth.findUserByIdentifier(username);
    if (!user || !Auth.verifyOrBurn(password, user && user.password_hash)) {
      await Auth.logEvent(user ? user.id : null, username, 'login_failure');
      return res.status(401).json({ error: 'Incorrect username/email or password.' });
    }
    const token = await Auth.createSession(user.id);
    await Auth.logEvent(user.id, user.username || user.email, 'login_success');
    res.json({ token, user: Auth.publicUser(user) });
  }));

  app.post('/api/auth/logout', handler(async (req, res) => {
    const authHeader = req.get('authorization') || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    await Auth.deleteSessionByToken(token);
    res.json({ ok: true });
  }));

  app.get('/api/auth/me', (req, res) => res.json({ user: Auth.publicUser(req.user) }));

  // Admin: manage dashboard accounts (superuser only)
  app.get('/api/admin/users', requireSuperuser, handler(async (_req, res) => {
    const rows = await Auth.listUsers();
    res.json(rows.map((r) => Auth.publicUser({ ...r, password_hash: '' })));
  }));

  // Admin only supplies an email + access tabs — no password. The account is
  // created inactive (no password_hash) and the user activates it themselves
  // via an emailed link, reusing the same token mechanism as "forgot password"
  // (Auth.createPasswordReset / Mail.sendInviteEmail), just with a longer TTL.
  app.post('/api/admin/users', requireSuperuser, handler(async (req, res) => {
    const { username, email, isSuperuser, allowedTabs } = req.body || {};
    if (!email) return res.status(400).json({ error: 'Email is required.' });
    if (username) {
      const existingUsername = await Auth.findUserByUsername(username);
      if (existingUsername) return res.status(409).json({ error: 'That username is already taken.' });
    }
    const existingEmail = await Auth.findUserByEmail(email);
    if (existingEmail) return res.status(409).json({ error: 'That email is already in use.' });
    const created = await Auth.createUser({ username: username || null, email, isSuperuser: !!isSuperuser, allowedTabs: allowedTabs || [] });
    const token = await Auth.createPasswordReset(created.id, Auth.INVITE_TTL_MS);
    const origin = Auth.linkOrigin(req.get('origin'));
    await Mail.sendInviteEmail({ to: email, activateUrl: `${origin}/?reset=${token}`, sentBy: req.user.username || req.user.email });
    await Auth.logEvent(req.user.id, req.user.username, 'admin_user_create',
      `invited dashboard user "${username || email}"${isSuperuser ? ' (superuser)' : ''}`);
    res.json(Auth.publicUser(created));
  }));

  app.patch('/api/admin/users/:id', requireSuperuser, handler(async (req, res) => {
    const target = await Auth.findUserById(req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    // Lockout guard: refuse to demote the last remaining superuser.
    if (target.is_superuser && req.body.isSuperuser === false && (await Auth.countSuperusers()) <= 1) {
      return res.status(400).json({ error: 'Cannot remove the last remaining superuser.' });
    }
    if (req.body.username) {
      const existingUsername = await Auth.findUserByUsername(req.body.username);
      if (existingUsername && existingUsername.id !== target.id) return res.status(409).json({ error: 'That username is already taken.' });
    }
    if (req.body.password && Auth.passwordProblem(req.body.password)) return res.status(400).json({ error: Auth.passwordProblem(req.body.password) });
    const updated = await Auth.updateUser(req.params.id, req.body || {});
    if (req.body.password) await Auth.deleteSessionsByUser(target.id);
    const changes = [];
    if (req.body.password) changes.push('password reset');
    if (req.body.isSuperuser !== undefined) changes.push(`superuser=${req.body.isSuperuser}`);
    if (req.body.allowedTabs !== undefined) changes.push(`tabs=[${(req.body.allowedTabs || []).join(',')}]`);
    await Auth.logEvent(req.user.id, req.user.username, 'admin_user_update',
      `updated "${target.username || target.email}": ${changes.join(', ') || 'no changes'}`);
    res.json(Auth.publicUser(updated));
  }));

  app.delete('/api/admin/users/:id', requireSuperuser, handler(async (req, res) => {
    const target = await Auth.findUserById(req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    if (target.is_superuser && (await Auth.countSuperusers()) <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last remaining superuser.' });
    }
    await Auth.deleteUser(req.params.id);
    await Auth.logEvent(req.user.id, req.user.username, 'admin_user_delete', `deleted dashboard user "${target.username || target.email}"`);
    res.json({ ok: true });
  }));

  app.get('/api/admin/audit-log', requireSuperuser, handler(async (req, res) => {
    const { limit, search, from, to, user } = req.query;
    const rows = await Auth.listAuditLog({ limit, search, from, to, user });
    res.json(rows);
  }));

  // Custom email (superuser): free sender/subject/body, one email per recipient.
  // SES still rejects a sender that isn't a verified identity.
  app.post('/api/admin/custom-email', requireSuperuser, handler(async (req, res) => {
    const { from, to, subject, body } = req.body || {};
    const addr = (x) => (/<([^<>]+)>\s*$/.exec(String(x)) || [, String(x)])[1].trim();
    const ok = (x) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(x);
    const list = [...new Set((Array.isArray(to) ? to : []).map((x) => String(x).trim()).filter(Boolean))];
    if (!ok(addr(from || '')) || !addr(from).toLowerCase().endsWith('@sayakaya.id')) return res.status(400).json({ error: 'Sender must be an @sayakaya.id address, e.g. "Sayakaya <hi@sayakaya.id>".' });
    if (!list.length || list.length > 50 || !list.every(ok)) return res.status(400).json({ error: 'Give 1-50 valid recipient emails.' });
    if (!String(subject || '').trim() || !String(body || '').trim()) return res.status(400).json({ error: 'Subject and body are required.' });
    const username = req.user.username || req.user.email;
    const results = await Promise.allSettled(list.map((r) => Mail.sendStatementEmail({
      to: r, subject, body, attachments: [], from, plain: true,
      log: { category: 'other', source: 'manual', sentBy: username, userId: req.user.id, description: 'Custom email' },
    })));
    const failed = list.filter((_, i) => results[i].status === 'rejected');
    await Auth.logEvent(req.user.id, username, 'email_custom', `custom email from ${from} to ${list.length - failed.length} recipient(s)${failed.length ? `, ${failed.length} failed` : ''}`);
    res.json({ sent: list.length - failed.length, failed });
  }));

  // Presentation decks (internal meetings)
  // Two independently grantable tabs — 'presentation' (AI Taskforce decks) and
  // 'monthly-review' — so an admin can hand out a login scoped to just one
  // deck family (e.g. a "monthly-review" account) without granting the other.
  // Served from presentation-docs/ rather than public/ so the PDF isn't
  // reachable by URL without such a session. Add one entry per new month's deck.
  const PRESENTATIONS = {
    // `html` = the animated version (?format=html); the PDF stays as fallback.
    july: { label: 'July 2026', file: 'Sayakaya AI taskforce presentation.pdf', html: 'ai-taskforce-july-2026.html', tab: 'presentation' },
    september: { label: 'September 2026', file: 'AI Taskforce Sayakaya - September.pdf', html: 'ai-taskforce-september-2026.html', tab: 'presentation' },
    november: { label: 'November 2026', file: 'AI Taskforce Sayakaya - Business Support.pdf', html: 'ai-taskforce-business-support-2026-11.html', tab: 'presentation' },
    december: { label: 'December 2026', html: 'ai-taskforce-december-2026.html', tab: 'presentation' },
    august: { label: 'August 2026', file: 'sayakaya-august-review-deck.pdf', html: 'design-deck/deck-print.html', tab: 'monthly-review' },
    'review-september': { label: 'September 2026', file: 'sayakaya-september-review-deck.pdf', html: 'design-deck-september/deck-print.html', tab: 'monthly-review' },
    'review-october': { label: 'October 2026', file: 'sayakaya-october-review-deck.pdf', html: 'design-deck-october/deck-print.html', tab: 'monthly-review' },
    'funnel-2026-12': { label: 'December 2026, User Funnel Lifecycle', file: 'funnel-lifecycle-2026-12.pdf', html: 'funnel-lifecycle-2026-12.html', tab: 'monthly-review' },
    'ua-2026-11': { label: 'User Acquisition, November 2026', file: 'sayakaya-2026-11-user-acquisition-deck.pdf', html: 'design-deck-ua/deck-print.html', tab: 'monthly-review' },
  };
  // The daily refresh publishes later months as review-YYYY-MM with no entry above.
  const REVIEW_KEY = /^review-(\d{4}-(?:0[1-9]|1[0-2]))$/;
  const presentationFor = (key) => PRESENTATIONS[key] || (REVIEW_KEY.test(key) && { tab: 'monthly-review', file: `sayakaya-${key.slice(7)}-review-deck.pdf`, html: `.draft-deck-${key.slice(7)}/deck-print.html` });
  app.get('/api/presentations', handler(async (req, res) => {
    if (!Auth.userCan(req.user, 'monthly-review')) return res.json({ decks: [] });
    const files = await fs.promises.readdir(path.join(__dirname, '..', 'presentation-docs'));
    res.json({ decks: files.map((f) => /^sayakaya-(\d{4}-(?:0[1-9]|1[0-2]))-review-deck\.pdf$/.exec(f)).filter(Boolean).map((m) => `review-${m[1]}`).sort() });
  }));
  app.get('/api/presentations/:month', handler(async (req, res) => {
    const deck = presentationFor(req.params.month);
    if (!deck) return res.status(404).json({ error: 'No deck for that month.' });
    if (!Auth.userCan(req.user, deck.tab)) return res.status(403).json({ error: `You do not have access to this section (${deck.tab}).` });
    const dir = path.join(__dirname, '..', 'presentation-docs');
    if (req.query.format === 'html') {
      if (!deck.html) return res.status(404).json({ error: 'No HTML version of that deck.' });
      return res.type('html').send(await fs.promises.readFile(path.join(dir, deck.html)));
    }
    res.type('application/pdf').send(await fs.promises.readFile(path.join(dir, deck.file)));
  }));

  // Auth: change your own password
  // Requires the current password (not just a valid session) so a hijacked-
  // but-still-valid token can't lock the real owner out permanently.
  app.post('/api/auth/change-password', handler(async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};
    if (!currentPassword || !newPassword) return res.status(400).json({ error: 'Current and new password are required.' });
    if (Auth.passwordProblem(newPassword)) return res.status(400).json({ error: Auth.passwordProblem(newPassword) });
    if (!Auth.verifyPassword(currentPassword, req.user.password_hash)) {
      // 400, not 401 — the session itself is still valid, only the typed
      // password is wrong. The frontend's api() helper force-logs-out on any
      // 401, which a wrong-current-password typo must not trigger.
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    await Auth.updateUser(req.user.id, { password: newPassword });
    const authHeader = req.get('authorization') || '';
    const currentToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    await Auth.deleteSessionsByUser(req.user.id, currentToken);
    await Auth.logEvent(req.user.id, req.user.username, 'password_change');
    res.json({ ok: true });
  }));

  // Auth: claim your own username (once)
  // Only for accounts created via email-only invite (no username yet). Once
  // set, further changes go through an admin — matching the picker's
  // disabled-once-set rule in the admin edit form.
  app.post('/api/auth/set-username', handler(async (req, res) => {
    const { username } = req.body || {};
    if (!username) return res.status(400).json({ error: 'Username is required.' });
    if (req.user.username) return res.status(400).json({ error: 'Username is already set. Ask an admin to change it.' });
    const existing = await Auth.findUserByUsername(username);
    if (existing) return res.status(409).json({ error: 'That username is already taken.' });
    const updated = await Auth.updateUser(req.user.id, { username });
    await Auth.logEvent(req.user.id, username, 'username_set', `set own username to "${username}"`);
    res.json({ user: Auth.publicUser(updated) });
  }));

  // Auth: forgot password (unauthenticated, like login)
  // Always responds with the same generic message regardless of whether the
  // username exists or has an email on file — otherwise the response itself
  // would let someone probe for valid usernames.
  app.post('/api/auth/forgot-password', handler(async (req, res) => {
    const generic = { ok: true, message: 'If that account has an email on file, a reset link has been sent.' };
    const { username } = req.body || {};
    if (!username) return res.json(generic);
    if (Auth.tooManyAttempts(`reset:${req.ip}`, 5, 5 * 60 * 1000) || Auth.tooManyAttempts(`reset:${String(username).toLowerCase()}`, 3, 5 * 60 * 1000)) return res.json(generic);
    const user = await Auth.findUserByIdentifier(username);
    if (user && user.email) {
      const token = await Auth.createPasswordReset(user.id);
      const origin = Auth.linkOrigin(req.get('origin'));
      const resetUrl = `${origin}/?reset=${token}`;
      await Mail.sendPasswordResetEmail({ to: user.email, username: user.username || user.email, resetUrl });
      await Auth.logEvent(user.id, user.username || user.email, 'password_reset_requested');
    }
    res.json(generic);
  }));

  app.post('/api/auth/reset-password', handler(async (req, res) => {
    const { token, newPassword } = req.body || {};
    if (!token || !newPassword) return res.status(400).json({ error: 'Token and new password are required.' });
    // Checked before the token is consumed so a too-short password doesn't burn the link.
    if (Auth.passwordProblem(newPassword)) return res.status(400).json({ error: Auth.passwordProblem(newPassword) });
    const userId = await Auth.consumePasswordReset(token);
    if (!userId) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' });
    const user = await Auth.findUserById(userId);
    await Auth.updateUser(userId, { password: newPassword });
    await Auth.deleteSessionsByUser(userId);
    await Auth.logEvent(userId, user ? (user.username || user.email) : '', 'password_reset');
    res.json({ ok: true });
  }));

  // Health
  // Pings BigQuery with a trivial query (no table scan, no cost) so the UI
  // can show a live/down connection indicator instead of just "the API server
  // itself responded".
  app.get('/api/health', async (_req, res) => {
    let bigquery = true, fx = null;
    try {
      [fx] = await Promise.race([
        runQuery('SELECT rate, rate_date FROM `sayakaya.main.fx_rates` ORDER BY rate_date DESC LIMIT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
      ]);
    } catch {
      bigquery = false;
    }
    res.json({ ok: true, project: PROJECT_ID, bigquery, fx, askEnabled: askEnabled() });
  });

  // Overview (KPIs)
  // aumDate is the Platform AUM card's own "as of" date, deliberately separate
  // from from/to (which only scope buy/sell/transaction figures) — see
  // platformAumAsOf in queries.js for why. Required, same as /api/funds/top
  // below; the frontend always defaults it (to the latest available date)
  // before this route is ever called.
  app.get('/api/overview', requireTab('overview'), handler(async (req, res) => {
    const { from, to, aumDate } = req.query;
    if (!aumDate) return res.status(400).json({ error: 'aumDate is required.' });
    const listing = String(req.query.listing || '').split(',');
    const fundIds = parseFundIds(req.query.fundIds);
    const uf = Q.normalizeUserFilter(req.query.userFilter);
    const [users, aum, tx, funds] = await Promise.all([
      runQuery(Q.overviewUsers(uf).sql, Q.overviewUsers(uf).params),
      runQuery(Q.platformAumAsOf(aumDate, fundIds, uf, listing).sql, Q.platformAumAsOf(aumDate, fundIds, uf, listing).params),
      runQuery(Q.overviewTx(from, to, fundIds, uf).sql, Q.overviewTx(from, to, fundIds, uf).params),
      runQuery(Q.overviewFunds(fundIds).sql, Q.overviewFunds(fundIds).params),
    ]);
    res.json({ ...users[0], ...aum[0], ...tx[0], ...funds[0] });
  }));

  // Trends
  app.get('/api/trends', requireTab('overview'), handler(async (req, res) => {
    const { from, to, granularity } = req.query;
    const q = Q.trends(from, to, granularity, parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));

  // Breakdowns
  app.get('/api/breakdown/:dimension', requireTab('overview'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.breakdownBy(req.params.dimension, from, to, parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));

  // Funds
  // Largest funds/MI by AUM, as of a date, from portfolio_with_code
  app.get('/api/funds/top/latest-date', requireTab('overview'), handler(async (_req, res) => {
    const d = Q.largestFundsLatestDate();
    const [row] = await runQuery(d.sql, d.params);
    res.json({ latestDate: row?.latest_date || null });
  }));
  app.get('/api/funds/top', requireTab('overview'), handler(async (req, res) => {
    const { date, excludeFunds } = req.query;
    if (!date) return res.status(400).json({ error: 'date is required.' });
    const exclude = excludeFunds ? String(excludeFunds).split(',').filter(Boolean) : [];
    const q = Q.largestFundsAum(req.query.groupBy, date, exclude, Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));
  // Shared by Overview, Performance, Users transactions (fund filter), and
  // Send fund performance (fund picker) — allow any.
  const requireOverviewOrPerformance = (req, res, next) => {
    if (['overview', 'performance', 'users-tx', 'send-fund-performance'].some((t) => Auth.userCan(req.user, t))) return next();
    res.status(403).json({ error: 'You do not have access to this section.' });
  };
  app.get('/api/funds/types', requireOverviewOrPerformance, handler(async (req, res) => {
    const q = Q.fundTypes(parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));
  // Shared by Overview (fund-filter dropdown) and Performance (trend picker).
  app.get('/api/funds/list', requireOverviewOrPerformance, handler(async (req, res) => {
    const q = Q.fundList(req.query.type);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Users
  app.get('/api/users/growth', requireTab('overview'), handler(async (_req, res) => {
    const q = Q.userGrowth();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/verification', requireTab('overview'), handler(async (req, res) => {
    const q = Q.verificationBreakdown(Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/by-province', requireTab('overview'), handler(async (req, res) => {
    const q = Q.usersByProvince(parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/top-cities', requireTab('overview'), handler(async (req, res) => {
    const q = Q.topCitiesByInvestors(req.query.limit, parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/top-cities-aum', requireTab('overview'), handler(async (req, res) => {
    const q = Q.topCitiesByAum(req.query.limit, parseFundIds(req.query.fundIds), Q.normalizeUserFilter(req.query.userFilter));
    res.json(await runQuery(q.sql, q.params));
  }));

  // Transactions explorer
  app.get('/api/transactions/filters', requireTab('remisier-tx'), handler(async (_req, res) => {
    const q = Q.txFilterValues();
    const rows = await runQuery(q.sql, q.params);
    res.json(rows[0] || { types: [], statuses: [] });
  }));

  app.get('/api/transactions', requireTab('remisier-tx'), handler(async (req, res) => {
    const q = Q.transactions(req.query);
    const [rows, countRows] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.countSql, q.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // SInvest transactions (raw KSEI/SInvest custodian feed, paged)
  app.get('/api/sinvest-transactions', requireTab('sinvest-tx'), handler(async (req, res) => {
    const { from, to, type, sid, search, limit, offset, sort, dir, amountMin, amountMax } = req.query;
    const q = Q.sinvestTransactions({ from, to, type, sid, search, limit: limit || 50, offset: offset || 0, sort, dir, amountMin, amountMax });
    const [rows, countRows] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.countSql, q.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // Users transactions (any investor, by SID/email/name)
  app.get('/api/users-transactions', requireTab('users-tx'), handler(async (req, res) => {
    const { q, type, status, fundId, fundName, promo, from, to, limit, offset, sort, dir, amountMin, amountMax, currency } = req.query;
    const query = Q.usersTransactions({ q, type, status, fundId, fundName, promo, from, to, limit: limit || 50, offset: offset || 0, sort, dir, amountMin, amountMax, currency });
    const [rows, countRows] = await Promise.all([
      runQuery(query.sql, query.params),
      runQuery(query.countSql, query.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // Summary panel above that list: subscription/redemption/net flow per
  // day, Monday week or month. Type and status stay out of it — both sides
  // always count and expired/cancelled rows never do.
  app.get('/api/users-transactions/summary', requireTab('users-tx'), handler(async (req, res) => {
    const { q, fundId, fundName, promo, from, to, granularity, amountMin, amountMax, currency } = req.query;
    const query = Q.usersTransactionsSummary({ q, fundId, fundName, promo, from, to, granularity, amountMin, amountMax, currency });
    res.json({ rows: await runQuery(query.sql, query.params) });
  }));

  // Event code tracking (generic — see queries.js:eventCodeWhere for why
  // `field` still picks referrer_code vs sales_code instead of a real event
  // column) — funnel, tagged users, cohort, and transaction detail for
  // whatever referral/sales codes an eventual event hands out.
  // HNWI bonus: the page sends the program's dates and thresholds from
  // public/hnwi-bonus-config.js and computes the bonus itself.
  app.get('/api/hnwi-bonus/data', requireTab('hnwi-bonus'), handler(async (req, res) => {
    const { startDate, purchaseFrom, purchaseTo, programTo, minAum, sam } = req.query;
    const promo = req.query.promo == null ? [] : [].concat(req.query.promo);
    const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
    if (![startDate, purchaseFrom, purchaseTo, programTo].every(isDate)) return res.status(400).json({ error: 'startDate, purchaseFrom, purchaseTo and programTo are required (YYYY-MM-DD).' });
    if (!(Number(minAum) > 0) || !sam || String(sam).length > 120) return res.status(400).json({ error: 'minAum and sam are required.' });
    if (!promo.length || promo.length > 20 || !promo.every((c) => /^[A-Za-z0-9_-]{1,60}$/.test(c))) return res.status(400).json({ error: 'promo: 1 to 20 promo codes.' });
    const c = Q.hnwiBonusCandidates({ promoCodes: promo, purchaseFrom, purchaseTo, startDate, minAum: Number(minAum), to: programTo });
    const candidates = await runQuery(c.sql, c.params, { redact: false });
    if (!candidates.length) return res.json({ candidates, transactions: [] });
    const t = Q.hnwiBonusTransactions({ userIds: candidates.map((r) => r.user_id), from: purchaseFrom, to: programTo, samManager: String(sam) });
    res.json({ candidates, transactions: await runQuery(t.sql, t.params) });
  }));

  // Promo recap: raw promo buys and promo participations (with holding
  // and fee from portfolio_with_code); the page builds the per-promo summary.
  const PROMO_CODE_RE = /^[A-Za-z0-9_*-]{1,60}$/;
  app.get('/api/promo-recap/data', requireTab('promo-recap'), handler(async (req, res) => {
    const promo = req.query.promo == null ? [] : [].concat(req.query.promo);
    const { from, to } = req.query;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from || '') || !/^\d{4}-\d{2}-\d{2}$/.test(to || '')) return res.status(400).json({ error: 'from and to are required (YYYY-MM-DD).' });
    if (promo.length > 50 || !promo.every((c) => PROMO_CODE_RE.test(c))) return res.status(400).json({ error: 'promo: up to 50 codes of letters, digits, -, _ or *.' });
    const q = Q.promoRecapData(from, to, promo);
    const [transactions, participants] = await Promise.all([
      runQuery(q.transactions.sql, q.transactions.params, { redact: false }),
      runQuery(q.participants.sql, q.participants.params, { redact: false }),
    ]);
    res.json({ transactions, participants });
  }));

  // Booth event: the page sends codes and dates from
  // public/booth-event-config.js and computes targets and incentives itself.
  const BOOTH_CODE_RE = /^[A-Za-z0-9_-]{2,40}$/;
  const BOOTH_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  app.get('/api/booth-event/data', requireTab('booth-event'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    const promo = req.query.promo == null ? [] : [].concat(req.query.promo);
    const { from, to, sam } = req.query;
    if (!codes.length || codes.length > 200 || promo.length > 200 || ![...codes, ...promo].every((c) => BOOTH_CODE_RE.test(c))) {
      return res.status(400).json({ error: 'codes: 1 to 200 codes of letters, digits, - or _.' });
    }
    if (!BOOTH_DATE_RE.test(from || '') || !BOOTH_DATE_RE.test(to || '')) return res.status(400).json({ error: 'from and to are required (YYYY-MM-DD).' });
    if (!sam || String(sam).length > 120) return res.status(400).json({ error: 'sam (investment manager name) is required.' });
    const q = Q.boothEventData({ codes, promoCodes: promo, from, to, samManager: String(sam) });
    const [customers, transactions, plans, fresh] = await Promise.all([
      runQuery(q.customers.sql, q.customers.params, { redact: false }),
      runQuery(q.transactions.sql, q.transactions.params),
      runQuery(q.plans.sql, q.plans.params),
      runQuery(q.fresh.sql, q.fresh.params),
    ]);
    res.json({ customers, transactions, plans, fresh });
  }));

  // Transaction list of the same people (every status except expired and
  // cancelled) with contact details and holding days per completed buy. It
  // reads a longer stretch of portfolio_fix, so it is a separate call the page
  // makes after the main data and gets a higher byte cap.
  app.get('/api/booth-event/transactions', requireTab('booth-event'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    const promo = req.query.promo == null ? [] : [].concat(req.query.promo);
    const { from, to, sam } = req.query;
    const hold = Number(req.query.hold || 30);
    if (!codes.length || codes.length > 200 || promo.length > 200 || ![...codes, ...promo].every((c) => BOOTH_CODE_RE.test(c))) {
      return res.status(400).json({ error: 'codes: 1 to 200 codes of letters, digits, - or _.' });
    }
    if (!BOOTH_DATE_RE.test(from || '') || !BOOTH_DATE_RE.test(to || '')) return res.status(400).json({ error: 'from and to are required (YYYY-MM-DD).' });
    if (!sam || String(sam).length > 120) return res.status(400).json({ error: 'sam (investment manager name) is required.' });
    if (!Number.isInteger(hold) || hold < 1 || hold > 365) return res.status(400).json({ error: 'hold: whole days, 1 to 365.' });
    const q = Q.boothEventTransactions({ codes, promoCodes: promo, from, to, samManager: String(sam), holdDays: hold });
    res.json({ rows: await runQuery(q.sql, q.params, { maxBytes: '4000000000' }) });
  }));

  app.get('/api/event-code/users', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to, limit, offset, sort, dir } = req.query;
    const q = Q.eventCodeUsers(field, codes, from, to, limit || 100, offset || 0, sort, dir);
    const [rows, countRows] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.countSql, q.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));
  app.get('/api/event-code/funnel', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to } = req.query;
    const q = Q.eventCodeFunnel(field, codes, from, to);
    const rows = await runQuery(q.sql, q.params);
    res.json(rows[0] || { tagged: 0, verified: 0, transacted: 0, repeat_transacted: 0 });
  }));
  app.get('/api/event-code/cohort', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to, grain, periods, basis } = req.query;
    const q = Q.eventCodeCohort(field, codes, from, to, grain, periods, basis);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/event-code/recap', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to, type, newOnly } = req.query;
    const q = Q.eventCodeRecap(field, codes, from, to, type, newOnly === '1');
    const [days, byCode, totals] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.codesSql, q.params),
      runQuery(q.totalsSql, q.params),
    ]);
    res.json({ days, byCode, transacting_users: Number(totals[0]?.transacting_users || 0) });
  }));
  app.get('/api/event-code/portfolio', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to, grain, periods } = req.query;
    const q = Q.eventCodePortfolio(field, codes, from, to, grain, periods);
    const [retention, summary] = await Promise.all([runQuery(q.sql, q.params), runQuery(q.summarySql, q.params)]);
    res.json({ retention, summary });
  }));
  app.get('/api/event-code/transactions', requireTab('event-code'), handler(async (req, res) => {
    const codes = req.query.codes == null ? [] : [].concat(req.query.codes);
    if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
    const { field, from, to, type, status, limit, offset, sort, dir, amountMin, amountMax, currency } = req.query;
    const referrerCodes = field === 'referrer_code' ? codes : [];
    const salesCodes = field === 'referrer_code' ? [] : codes;
    const q = Q.remisierTransactions({ referrerCodes, salesCodes, type, status, from, to, limit: limit || 100, offset: offset || 0, sort, dir, amountMin, amountMax, currency });
    const [rows, countRows] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.countSql, q.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // AUM history (mi_fee_logs.mi_fee)
  app.get('/api/aum-history', requireTab('aum'), handler(async (req, res) => {
    const { from, to, granularity } = req.query;
    const q = Q.aumHistory(from, to, granularity);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/revenue-trend', requireTab('revenue-trend'), handler(async (req, res) => {
    const { from, to, granularity } = req.query;
    const q = Q.revenueTrend(from, to, granularity);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/revenue-trend/drill', requireTab('revenue-trend'), handler(async (req, res) => {
    const { from, to, granularity, period } = req.query;
    if (!period) return res.status(400).json({ error: 'period is required.' });
    const q = Q.revenueTrendDrill(from, to, granularity, period);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/aum-history/drill', requireTab('aum'), handler(async (req, res) => {
    const { start, end } = req.query;
    if (!start || !end) return res.status(400).json({ error: 'start and end are required.' });
    const q = Q.aumHistoryDrill(start, end);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Top investors (subscribers / redeemers / net deposit)
  app.get('/api/top-investors', requireTab('top-investors'), handler(async (req, res) => {
    const q = Q.topInvestors(req.query);
    res.json(await runQuery(q.sql, q.params));
  }));

  // User portfolio lookup (search by SID, print one user's portfolio)
  // Shared by Portfolio, Portfolio Explorer, Portfolio (Fix), Portfolio (TX), Portfolio (SInvest), Send statement, Send fund performance, and User behavior: allow any.
  const requireAnyPortfolio = (req, res, next) => {
    if (Auth.userCan(req.user, 'portfolio') || Auth.userCan(req.user, 'portfolio-explorer') || Auth.userCan(req.user, 'portfolio-fix') || Auth.userCan(req.user, 'portfolio-tx') || Auth.userCan(req.user, 'portfolio-sinvest') || Auth.userCan(req.user, 'spt') || Auth.userCan(req.user, 'send-statement') || Auth.userCan(req.user, 'send-fund-performance') || Auth.userCan(req.user, 'user-behavior')) return next();
    res.status(403).json({ error: 'You do not have access to this section.' });
  };
  app.get('/api/users/search', requireAnyPortfolio, handler(async (req, res) => {
    const q = Q.userSearch(req.query.q);
    res.json(await runQuery(q.sql, q.params));
  }));
  // Find-all-by-code for the Portfolio tabs' bulk-export basket — same lookup
  // Remisier sharing uses (remisierUsers), just reachable by anyone with
  // portfolio access instead of gated on the remisier tabs.
  app.get('/api/users/by-code', requireAnyPortfolio, handler(async (req, res) => {
    const { field, code } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierUsers(field, code);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/portfolio', requireTab('portfolio'), handler(async (req, res) => {
    const { userId, sid, date } = req.query;
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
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
    const latestDate = dRows[0]?.latest_date || null;
    // Regular/bonus split is always current-live (portfolios/bonus_portfolios
    // don't have history), so it doesn't make sense to show it as if it were
    // "as of" a past date — omit it in that mode rather than show a misleading number.
    res.json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null, latestDate });
    // A named individual's holdings, not aggregate BigQuery analytics — worth
    // its own audit trail entry (who looked up which investor, and when).
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  }));

  // Portfolio (Fix): same as Portfolio (PWC) above, but the as-of-date
  // snapshot is read from portfolio_fix instead of portfolio_with_code (see
  // userHoldingsAsOfFix in queries.js for why). Live (no date) holdings are
  // identical to Portfolio (PWC) — both read the same real-time userHoldings().
  app.get('/api/portfolio-fix', requireTab('portfolio-fix'), handler(async (req, res) => {
    const { userId, sid, date } = req.query;
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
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
    const latestDate = dRows[0]?.latest_date || null;
    res.json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null, latestDate });
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio_fix', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  }));

  // Portfolio (TX): holdings with avg_buy_price computed straight from
  // the transaction ledger (see userHoldingsFromTx in queries.js) instead of
  // trusting portfolios.initial_price. An as-of-date reconstructs holdings
  // purely from transactions up to that date (userHoldingsFromTxAsOf) —
  // bonus units are excluded in that mode since bonus_portfolios has no
  // history to reconstruct from (see its comment in queries.js). AUM
  // chart comes from the ledger x NAV (userAumHistoryFromTx), performance
  // reuses portfolio_fix.
  app.get('/api/portfolio-tx', requireTab('portfolio-tx'), handler(async (req, res) => {
    const { userId, sid, date } = req.query;
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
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
    res.json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null });
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio_tx', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  }));

  // Portfolio (SInvest): same as Portfolio (TX), but holdings are built
  // entirely from the custodian feed (sinvest.trx_history) instead of the
  // app's own transactions table (see sinvestHoldings/sinvestHoldingsAsOf in
  // queries.js). split/performance/history still come from the app's own
  // live state and portfolio_fix — those aren't sourced from sinvest.
  app.get('/api/portfolio-sinvest', requireTab('portfolio-sinvest'), handler(async (req, res) => {
    const { userId, sid, date } = req.query;
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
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
    res.json({ holdings, split: date ? null : splitRows[0], performance, history, recentTx, asOfDate: date || null });
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio_sinvest', `SID ${sid}${date ? ` as of ${date}` : ''}`);
  }));

  // SPT: yearly tax summary from the custodian feed; portfolio_fix only validates the latest snapshot.
  async function sptData(sid, year, src) {
    if (!/^[A-Za-z0-9]{3,30}$/.test(sid || '') || !(year >= 2000 && year <= new Date().getFullYear())) return null;
    src = src === 'db' ? 'db' : 'sinvest';
    const l = Q.sptLedger(sid, src), f = Q.sptFix(sid);
    const [rows, fix] = await Promise.all([runQuery(l.sql, l.params), runQuery(f.sql, f.params)]);
    const cutoff = fix[0] && new Date(Date.parse(fix[0].d) - 864e5).toISOString().slice(0, 10).replace(/-/g, '');
    const r = Q.sptCompute(rows, year, cutoff);
    const check = fix[0] && { date: fix[0].d, fixCost: fix[0].cost, calcCost: r.cutCost, diffPct: fix[0].cost ? Math.round((r.cutCost - fix[0].cost) / fix[0].cost * 1e4) / 100 : null };
    return { sid, src, rows: rows.length, last: rows.reduce((m, x) => (x.d > m ? x.d : m), ''), report: r, check };
  }
  app.get('/api/spt', requireTab('spt'), handler(async (req, res) => {
    const d = await sptData(String(req.query.sid || ''), Number(req.query.year), req.query.src);
    if (!d) return res.status(400).json({ error: 'Valid SID and year are required.' });
    if (!d.rows) return res.status(404).json({ error: `No ${d.src === 'db' ? 'backoffice' : 'SInvest'} transactions for this SID.` });
    res.json(d);
    await Auth.logEvent(req.user.id, req.user.username, 'view_spt', `SID ${d.sid} ${d.report.year}`);
  }));
  app.get('/api/spt/pdf', requireTab('spt'), handler(async (req, res) => {
    const d = await sptData(String(req.query.sid || ''), Number(req.query.year), req.query.src);
    if (!d || !d.rows) return res.status(d ? 404 : 400).json({ error: d ? `No ${d.src === 'db' ? 'backoffice' : 'SInvest'} transactions for this SID.` : 'Valid SID and year are required.' });
    res.setHeader('Content-Type', 'application/pdf');
    res.send(await PDF.sptReport({ sid: d.sid, ...d.report }));
  }));

  // Portfolio Explorer (goal_snapshots, point-in-time by date)
  app.get('/api/portfolio-explorer', requireTab('portfolio-explorer'), handler(async (req, res) => {
    const { userId, sid } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    // Always look up the latest available snapshot date, even when a specific
    // date was requested — the UI shows it alongside asOfDate so it's obvious
    // whether the picked date actually has data, and how it compares to "now".
    const d = Q.goalLatestSnapshotDate(userId);
    const [dRow] = await runQuery(d.sql, d.params);
    const latestDate = dRow?.latest_date || null;
    const asOfDate = req.query.date || latestDate || null;
    if (!asOfDate) return res.json({ asOfDate: null, latestDate: null, holdings: [], byGoal: [], performance: [], history: [] });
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
    res.json({ asOfDate, latestDate, holdings, byGoal, performance, history });
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio', `SID ${sid || userId} as of ${asOfDate} (explorer)`);
  }));

  // HNWI (High Net Worth Individual): investors above an AUM threshold,
  // as of a date, from portfolio_with_code
  app.get('/api/hnwi/latest-date', requireTab('hnwi'), handler(async (_req, res) => {
    const d = Q.hnwiLatestDate();
    const [row] = await runQuery(d.sql, d.params);
    res.json({ latestDate: row?.latest_date || null });
  }));
  app.get('/api/hnwi/total', requireTab('hnwi'), handler(async (req, res) => {
    const { date, minAum, maxAum, limit } = req.query;
    if (!date) return res.status(400).json({ error: 'date is required.' });
    const q = Q.hnwiTotal(date, minAum, maxAum, limit);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/hnwi/by-fund', requireTab('hnwi'), handler(async (req, res) => {
    const { date, minAum, maxAum, minFundAum, maxFundAum, limit } = req.query;
    if (!date) return res.status(400).json({ error: 'date is required.' });
    const q = Q.hnwiByFund(date, minAum, maxAum, minFundAum, maxFundAum, limit);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Dormant win-back: computed live from main.transactions, see
  // queries.js (DORMANT_EPISODES_CTE) for the gap/conversion methodology
  app.get('/api/dormant/conversion-summary', requireTab('dormant'), handler(async (_req, res) => {
    const q = Q.dormantConversionSummary();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/dormant/repeat-buyers', requireTab('dormant'), handler(async (_req, res) => {
    const q = Q.dormantRepeatBuyers();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/dormant/time-to-convert', requireTab('dormant'), handler(async (_req, res) => {
    const q = Q.dormantTimeToConvert();
    res.json(await runQuery(q.sql, q.params));
  }));

  // Kalcer (ambassadors): raw referral links + dated AUM, no bonus math
  // (see queries.js for why)
  app.get('/api/kalcer/latest-date', requireTab('kalcer'), handler(async (_req, res) => {
    const q = Q.kalcerLatestDate();
    const [row] = await runQuery(q.sql, q.params);
    res.json({ latestDate: row?.latest_date || null });
  }));
  app.get('/api/kalcer/summary', requireTab('kalcer'), handler(async (req, res) => {
    const { date, q } = req.query;
    if (!date) return res.status(400).json({ error: 'date is required.' });
    const query = Q.kalcerAmbassadorSummary(date, q);
    res.json(await runQuery(query.sql, query.params));
  }));
  app.get('/api/kalcer/detail', requireTab('kalcer'), handler(async (req, res) => {
    const { date, q } = req.query;
    if (!date) return res.status(400).json({ error: 'date is required.' });
    const query = Q.kalcerReferralDetail(date, q);
    res.json(await runQuery(query.sql, query.params));
  }));

  // Push delivery: FCM's own send-pipeline health log (own dataset)
  app.get('/api/push/trend', requireTab('push'), handler(async (req, res) => {
    const { from, to, granularity } = req.query;
    const q = Q.pushTrend(from, to, granularity);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/push/by-campaign', requireTab('push'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.pushByCampaign(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/push/by-platform', requireTab('push'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.pushByPlatform(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Marketing attribution: Adjust's mobile attribution events (own dataset) --
  app.get('/api/marketing/funnel', requireTab('marketing'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.marketingFunnelByChannel(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // App health: Crashlytics + Performance Monitoring (own datasets)
  app.get('/api/app-health/crashes', requireTab('app-health'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.appCrashIssues(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/app-health/performance', requireTab('app-health'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.appPerfTraces(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Investor journey (tab id user-behavior): one investor's GA4 events
  // (user_id) and transactions on one timeline, see queries.js
  app.get('/api/behavior/user', requireTab('user-behavior'), handler(async (req, res) => {
    const { userId, from, to } = req.query;
    if (!userId) return res.status(400).json({ error: 'userId is required.' });
    const p = Q.behaviorUserProfile(userId, from, to);
    const t = Q.behaviorUserTimeline(userId, from, to);
    const [profile, timeline] = await Promise.all([runQuery(p.sql, p.params), runQuery(t.sql, t.params)]);
    // A named individual's activity, not aggregate analytics: audited like a portfolio lookup.
    await Auth.logEvent(req.user.id, req.user.username || req.user.email, 'view_user_journey', `SID ${PDF.val(profile[0]?.sid) || userId}`);
    res.json({ profile: profile[0] || null, timeline });
  }));

  // Analysis tabs: GA4 app events joined to the main database by
  // user_id, one tab each for buying, onboarding, selling, app features and
  // the sign-up funnel, see queries.js
  const ANALYSIS_ROUTES = [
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
  ANALYSIS_ROUTES.forEach(([tab, prefix, builders]) => Object.entries(builders).forEach(([key, build]) => (
    app.get(`/api/${prefix}/${key}`, requireTab(tab), handler(async (req, res) => {
      const q = build(req.query.from, req.query.to);
      res.json(await runQuery(q.sql, q.params));
    }))
  )));
  // How well GA4 and the main database line up, shown on every analysis tab.
  app.get('/api/analysis/coverage', (req, res, next) => (
    ANALYSIS_ROUTES.some(([tab]) => Auth.userCan(req.user, tab)) ? next() : res.status(403).json({ error: 'You do not have access to this section.' })
  ), handler(async (req, res) => {
    const q = Q.analysisCoverage(req.query.from, req.query.to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // "Data as of" note under each section: last write time per warehouse table. Any logged-in user.
  app.get('/api/data-freshness', handler(async (_req, res) => {
    const q = Q.dataFreshness();
    res.json(await runQuery(q.sql, q.params));
  }));

  // MIS Report manual download input (upsert)
  app.post('/api/mis/download', requireTab('mis-report'), handler(async (req, res) => {
    const rows = Array.isArray(req.body) ? req.body : [req.body];
    if (!rows.length || rows.length > 62) return res.status(400).json({ error: 'rows: 1-62 required' });
    if (rows.some((r) => !/^\d{4}-\d{2}-\d{2}$/.test(r && r.date) || ['ios', 'android', 'uninstall'].some((k) => r[k] != null && r[k] !== '' && !Number.isInteger(Number(r[k]))))) {
      return res.status(400).json({ error: 'date YYYY-MM-DD and integer ios/android/uninstall required' });
    }
    const q = Q.misDownloadUpsert(rows); await runQuery(q.sql, q.params);
    res.json({ ok: true, updated: rows.length });
  }));

  // Product performance (NAV % change per fund type, external Apollo DB) --
  app.get('/api/product-performance', requireTab('performance'), handler(async (_req, res) => {
    const q = Q.productPerformance();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/product-performance/detail', requireTab('performance'), handler(async (req, res) => {
    const q = Q.productPerformanceDetail(req.query.asOf);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/product-performance/trend', requireTab('performance'), handler(async (req, res) => {
    const { type, period, limit } = req.query;
    const funds = req.query.funds == null ? [] : [].concat(req.query.funds);
    const q = Q.fundNavTrend({ type, period, limit, funds });
    res.json(await runQuery(q.sql, q.params));
  }));

  // Growth: campaigns, referrals, switching, manager/demographic AUM
  app.get('/api/campaigns/performance', requireTab('growth'), handler(async (req, res) => {
    const q = Q.campaignPerformance(req.query.limit);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/switching/top-pairs', requireTab('growth'), handler(async (req, res) => {
    const q = Q.switchingTopPairs(req.query.limit);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/funds/by-manager', requireTab('growth'), handler(async (req, res) => {
    const q = Q.aumByManager(req.query.limit);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/aum-by-risk', requireTab('growth'), handler(async (_req, res) => {
    const q = Q.aumByRisk();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/users/aum-by-income', requireTab('growth'), handler(async (_req, res) => {
    const q = Q.aumByIncome();
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/referrals/top', requireTab('growth'), handler(async (req, res) => {
    const q = Q.topReferrers(req.query.limit);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Reconciliation: app ledger vs custodian (sinvest) feed
  app.get('/api/reconciliation', requireTab('reconciliation'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.reconciliationDaily(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Revenue: management fee earned per fund/period
  app.get('/api/revenue', requireTab('revenue'), handler(async (req, res) => {
    const { from, to, granularity, fund, mi } = req.query;
    const q = Q.revenueDetail(from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));

  app.get('/api/revenue/summary', requireTab('revenue'), handler(async (req, res) => {
    const { from, to, granularity, fund, mi } = req.query;
    const q = Q.revenueMonthlySummary(from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Revenue v2: same as Revenue above, but AUM sourced from goal_snapshots
  app.get('/api/revenue-v2', requireTab('revenue2'), handler(async (req, res) => {
    const { from, to, granularity, fund, mi } = req.query;
    const q = Q.revenueV2Detail(from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/revenue-v2/summary', requireTab('revenue2'), handler(async (req, res) => {
    const { from, to, granularity, fund, mi } = req.query;
    const q = Q.revenueV2MonthlySummary(from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));

  // User lifetime: Revenue (PWC) math grouped per investor, plus the
  // lifetime dates (registration / first buy / holding span) around it
  app.get('/api/user-lifetime', requireTab('user-lifetime'), handler(async (req, res) => {
    const { from, to, fund, mi, sid, limit } = req.query;
    const q = Q.userLifetimeUsers(from, to, fund, mi, sid, Math.min(Number(limit) || 200, 2000));
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/user-lifetime/summary', requireTab('user-lifetime'), handler(async (req, res) => {
    const { from, to, granularity, fund, mi } = req.query;
    const q = Q.userLifetimeSummary(from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/user-lifetime/detail', requireTab('user-lifetime'), handler(async (req, res) => {
    const { sid, from, to, granularity, fund, mi } = req.query;
    if (!sid) return res.status(400).json({ error: 'sid is required.' });
    const q = Q.userLifetimeDetail(sid, from, to, granularity, fund, mi);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Campaign revenue: management fee earned on promo-locked units
  app.get('/api/campaign-revenue', requireTab('campaign-revenue'), handler(async (req, res) => {
    const { from, to, granularity, promo } = req.query;
    const q = Q.campaignRevenueDetail(from, to, granularity, promo);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/campaign-revenue/campaigns', requireTab('campaign-revenue'), handler(async (req, res) => {
    const { from, to, promo } = req.query;
    const q = Q.campaignRevenueByCampaign(from, to, promo);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/campaign-revenue/summary', requireTab('campaign-revenue'), handler(async (req, res) => {
    const { from, to, granularity, promo } = req.query;
    const q = Q.campaignRevenueSummary(from, to, granularity, promo);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Referral program: Sep-Dec 2026 T&C eligibility report
  app.get('/api/referral-program/detail', requireTab('referral-program'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralProgramDetail(from, to, 'created_at');
    res.json(computeReferralEligibility(await runQuery(q.sql, q.params)));
  }));

  // Per-inviter leaderboard: the frontend merges this with the detail rows
  // above (grouped by inviter_sid) for the full invited->transacted->
  // qualifying->pending/eligible funnel — see queries.js:referralInviterStats.
  app.get('/api/referral-program/inviter-stats', requireTab('referral-program'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralInviterStats(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Row-level roster behind the leaderboard's "Invited" count — see
  // queries.js:referralInvitedUsers.
  app.get('/api/referral-program/invited', requireTab('referral-program'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralInvitedUsers(from, to, false);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Referral program (kyc based): an exact copy of the section above —
  // same T&C eligibility rule, same detail-row shape, same leaderboard shape
  // — with exactly one thing swapped throughout: every place the main tab
  // gates the funnel by the invitee's registration date (invitee.created_at)
  // this one gates it by their KYC verification date (invitee.verified_at)
  // instead, same 1-day grace window. See queries.js:referralInviterStatsAlt
  // and referralProgramDetail's inviteeDateField param. Own tab permission
  // ('referral-program-alt', kept as-is so existing dashboard_users.allowed_tabs
  // grants don't silently break) so it's assignable independently of the main
  // section.
  app.get('/api/referral-program-alt/detail', requireTab('referral-program-alt'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralProgramDetail(from, to, 'verified_at');
    res.json(computeReferralEligibility(await runQuery(q.sql, q.params)));
  }));

  app.get('/api/referral-program-alt/inviter-stats', requireTab('referral-program-alt'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralInviterStatsAlt(from, to);
    res.json(await runQuery(q.sql, q.params));
  }));

  app.get('/api/referral-program-alt/invited', requireTab('referral-program-alt'), handler(async (req, res) => {
    const { from, to } = req.query;
    const q = Q.referralInvitedUsers(from, to, true);
    res.json(await runQuery(q.sql, q.params));
  }));

  // Remisier sharing: management fee revenue for one remisier's users,
  // from goal_snapshots, split as a portion of the AperD share
  // Shared by Remisier sharing and its PWC sibling — allow either.
  const requireAnyRemisier = (req, res, next) => {
    if (Auth.userCan(req.user, 'remisier') || Auth.userCan(req.user, 'remisier-pwc')) return next();
    res.status(403).json({ error: 'You do not have access to this section.' });
  };
  app.get('/api/remisier/users', requireAnyRemisier, handler(async (req, res) => {
    const { field, code } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierUsers(field, code);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/remisier/revenue', requireTab('remisier'), handler(async (req, res) => {
    const { field, code, from, to, granularity, portion } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierRevenueDetail(field, code, from, to, granularity, Number(portion) || 0);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/remisier/revenue/summary', requireTab('remisier'), handler(async (req, res) => {
    const { field, code, from, to, granularity, portion } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierRevenueSummary(field, code, from, to, granularity, Number(portion) || 0);
    res.json(await runQuery(q.sql, q.params));
  }));
  // Remisier sharing (portfolio_with_code): same as above, AUM sourced
  // from mi_fee_logs.portfolio_with_code instead of goal_snapshots
  app.get('/api/remisier/revenue-pwc', requireTab('remisier-pwc'), handler(async (req, res) => {
    const { field, code, from, to, granularity, portion } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierRevenuePwcDetail(field, code, from, to, granularity, Number(portion) || 0);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/remisier/revenue-pwc/summary', requireTab('remisier-pwc'), handler(async (req, res) => {
    const { field, code, from, to, granularity, portion } = req.query;
    if (!code) return res.status(400).json({ error: 'code is required.' });
    const q = Q.remisierRevenuePwcSummary(field, code, from, to, granularity, Number(portion) || 0);
    res.json(await runQuery(q.sql, q.params));
  }));
  app.get('/api/remisier/transactions', requireTab('remisier-tx'), handler(async (req, res) => {
    const referrerCodes = req.query.referrerCodes == null ? [] : [].concat(req.query.referrerCodes);
    const salesCodes = req.query.salesCodes == null ? [] : [].concat(req.query.salesCodes);
    if (!referrerCodes.length && !salesCodes.length) return res.status(400).json({ error: 'At least one referrer_code or sales_code is required.' });
    const { from, to, type, status, limit, offset, sort, dir, amountMin, amountMax, currency } = req.query;
    const q = Q.remisierTransactions({ referrerCodes, salesCodes, type, status, from, to, limit: limit || 100, offset: offset || 0, sort, dir, amountMin, amountMax, currency });
    const [rows, countRows] = await Promise.all([
      runQuery(q.sql, q.params),
      runQuery(q.countSql, q.params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // Predictive models (BigQuery ML)
  app.get('/api/ml/status', requireTab('predict'), async (_req, res) => {
    try {
      const models = await ML.status();
      res.json({ ready: models.length > 0, models });
    } catch {
      res.json({ ready: false, models: [] }); // ml dataset not created yet
    }
  });
  app.get('/api/predict/aum', requireTab('predict'), handler(async (req, res) => res.json(await ML.aumForecast(req.query.horizon))));
  app.get('/api/predict/transactions', requireTab('predict'), handler(async (req, res) => res.json(await ML.txForecast(req.query.horizon))));
  app.get('/api/predict/churn', requireTab('predict'), handler(async (req, res) => res.json(await ML.churnPredictions(req.query.limit))));
  app.get('/api/churn/overview', requireTab('predict'), handler(async (_req, res) => res.json(await ML.churnOverview())));
  app.get('/api/retention/cohorts', requireTab('predict'), handler(async (req, res) => res.json(await ML.retentionCohorts(req.query.months))));
  app.get('/api/retention/aum-cohorts', requireTab('predict'), handler(async (req, res) => res.json(await ML.aumRetentionCohorts(req.query.months))));

  // When these models last (re)trained, and who/what triggered it — read
  // from the audit log rather than a dedicated table, since a training run
  // is already a loggable event and this is its only consumer.
  app.get('/api/ml/retrain-status', requireTab('predict'), handler(async (_req, res) => {
    const [last] = await Auth.listAuditLog({ action: 'ml_retrain', limit: 1 });
    res.json(last ? { lastRetrainedAt: last.created_at, lastRetrainedBy: last.username, detail: last.detail } : { lastRetrainedAt: null });
  }));
  // Manual "Retrain now" — superuser-gated since it burns real BigQuery
  // compute on demand (the automatic path is the monthly cron below).
  app.post('/api/ml/retrain', requireSuperuser, handler(async (req, res) => {
    const result = await MLTrain.retrainModels();
    const detail = result.steps.map((s) => `${s.step}: ${s.ok ? 'ok' : `failed (${s.error})`}`).join('; ');
    await Auth.logEvent(req.user.id, req.user.username, 'ml_retrain', detail);
    res.json(result);
  }));

  // Generic multi-table explorer
  app.get('/api/explore/_meta', requireTab('explorer'), handler(async (_req, res) => {
    res.json(EX.meta());
  }));

  app.get('/api/explore/:dataset/filters/:filter', requireTab('explorer'), handler(async (req, res) => {
    const sql = EX.filterValuesSql(req.params.dataset, req.params.filter);
    if (!sql) return res.json({ values: [] });
    const rows = await runQuery(sql, {});
    res.json({ values: rows.map((r) => r.v).filter((v) => v !== null) });
  }));

  app.get('/api/explore/:dataset', requireTab('explorer'), handler(async (req, res) => {
    const { sql, countSql, params } = EX.buildExplore(req.params.dataset, req.query);
    const [rows, countRows] = await Promise.all([
      runQuery(sql, params),
      runQuery(countSql, params),
    ]);
    res.json({ rows, total: Number(countRows[0]?.total || 0) });
  }));

  // Ask (natural language -> SQL via Anthropic)
  app.get('/api/ask/tables', requireTab('ask'), (req, res) => res.json({ tables: TABLES }));

  app.post('/api/ask', requireTab('ask'), async (req, res) => {
    const question = (req.body && req.body.question || '').trim();
    const context = (req.body && req.body.context || '').trim() || null;
    // Last few turns of this conversation, for follow-up questions ("now split
    // that by month") — capped so the prompt doesn't grow unbounded.
    const rawHistory = (req.body && req.body.history) || [];
    const history = Array.isArray(rawHistory)
      ? rawHistory.filter((h) => h && typeof h.question === 'string' && typeof h.sql === 'string').slice(-20)
      : [];
    if (!question) return res.status(400).json({ error: 'Type a question first.' });
    // Same step-up check as /api/sql/run: a superuser can lift column
    // redaction for one question, but only by re-proving their password on
    // this specific request.
    let redact = true;
    if (req.body && req.body.unredact) {
      if (!req.user.is_superuser) return res.status(403).json({ error: 'Only a superuser can include restricted columns.' });
      if (!req.body.password || !Auth.verifyPassword(req.body.password, req.user.password_hash)) {
        return res.status(401).json({ error: 'Incorrect password.' });
      }
      redact = false;
    }
    try {
      const { sql, rows, answer, action } = await ask(question, context, history, req.user, { redact, tabs: req.body.tabs });
      await Auth.logEvent(req.user.id, req.user.username, 'ask', `${question} (${action ? `action ${action.type}` : answer ? 'answered without data' : `${rows.length} rows`})` + (redact ? '' : ' [unredacted]'));
      res.json({ sql, rows, count: rows.length, answer, action });
    } catch (err) {
      console.error('[POST /api/ask]', err.message);
      await Auth.logEvent(req.user.id, req.user.username, 'ask', `${question}, failed: ${err.message}`);
      res.status(400).json({ error: err.message, sql: err.sql || null });
    }
  });

  app.post('/api/ask/chart', requireTab('ask'), handler(async (req, res) => {
    const { question, rows, hint } = req.body || {};
    res.json(await suggestChart(question, rows, hint));
  }));

  app.post('/api/ask/explain', requireTab('ask'), handler(async (req, res) => {
    const { question, rows, lang } = req.body || {};
    res.json(await explainResult(question, rows || [], lang));
  }));

  // AI Insights tab. Each call is independent so the page can load them on demand.
  app.get('/api/ai/digest', requireTab('ai-insights'), handler(async (req, res) => res.json(await Insights.digest(req.query.lang))));
  app.get('/api/ai/anomalies', requireTab('ai-insights'), handler(async (_req, res) => res.json(await Insights.anomalies())));
  app.get('/api/ai/churn-actions', requireTab('ai-insights'), handler(async (_req, res) => res.json(await Insights.churnActions())));
  app.get('/api/ai/watchdog', requireTab('ai-insights'), handler(async (req, res) => res.json(await Insights.watchdog(req.query.lang))));
  app.post('/api/ai/portfolio-narrative', requireAnyPortfolio, handler(async (req, res) => {
    const { userId, sid, lang } = req.body || {};
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
    const out = await Insights.portfolioNarrative(userId, sid, lang);
    res.json(out);
    await Auth.logEvent(req.user.id, req.user.username, 'view_portfolio_narrative', `SID ${sid}`);
  }));

  // SQL Lab
  app.post('/api/sql/estimate', requireTab('sql'), handler(async (req, res) => {
    const v = validateAdHoc(req.body.sql);
    if (!v.ok) return res.status(400).json({ error: v.error });
    const { bytes } = await dryRun(capRows(v.sql, req.body.limit || 5000));
    res.json({ bytes, withinLimit: bytes <= Number(MAX_BYTES_BILLED) });
  }));

  app.post('/api/sql/run', requireTab('sql'), handler(async (req, res) => {
    const v = validateAdHoc(req.body.sql);
    if (!v.ok) return res.status(400).json({ error: v.error });
    // Restricted columns (password, KYC fields, etc.) are redacted from every
    // result by default (see runQuery/redactSensitiveColumns in bigquery.js).
    // A superuser can lift that for one query, but only by re-proving their
    // identity with their current password on this specific request — being
    // logged in as a superuser alone isn't enough, since a bypass this wide
    // deserves its own step-up check, not just a role flag.
    let redact = true;
    if (req.body.unredact) {
      if (!req.user.is_superuser) return res.status(403).json({ error: 'Only a superuser can include restricted columns.' });
      if (!req.body.password || !Auth.verifyPassword(req.body.password, req.user.password_hash)) {
        return res.status(401).json({ error: 'Incorrect password.' });
      }
      redact = false;
    }
    const rows = await runQuery(capRows(v.sql, req.body.limit || 5000), {}, { redact });
    await Auth.logEvent(req.user.id, req.user.username, 'sql_run', v.sql.slice(0, 300) + (redact ? '' : ' [unredacted]'));
    res.json({ rows, count: rows.length });
  }));

  // Exports
  // Every exported file is remarked with the requesting user: their name is
  // appended to the filename, and (for xlsx/pdf) written into the file's own
  // "last modified by" / Author document property \u2014 the server already knows
  // who's asking (validated session), so this needs no support from the
  // frontend export buttons.
  function filenameWithUser(name, username) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
    return `${name}_${username}_${ts}`;
  }
  function sendCsv(res, rows, name, username) {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameWithUser(name, username)}.csv"`);
    res.send('\uFEFF' + toCsv(rows));
  }
  function sendTxt(res, rows, name, username) {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameWithUser(name, username)}.txt"`);
    res.send('\uFEFF' + toTxt(rows, '|'));
  }
  async function sendXlsx(res, rows, name, username, pctCols = []) {
    const buf = await toXlsxBuffer(rows, name, pctCols, username);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameWithUser(name, username)}.xlsx"`);
    res.send(Buffer.from(buf));
  }
  async function sendXlsxMulti(res, sheets, name, username) {
    const buf = await toXlsxMultiSheet(sheets, username);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameWithUser(name, username)}.xlsx"`);
    res.send(Buffer.from(buf));
  }
  function sendPdf(res, buf, name, username) {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filenameWithUser(name, username)}.pdf"`);
    res.send(buf);
  }

  app.post('/api/export', handler(async (req, res) => {
    const { source, format = 'csv', filename = 'export', sql, limit } = req.body || {};
    const tab = EXPORT_SOURCE_TAB[source];
    if (!tab) return res.status(400).json({ error: 'Unknown export source.' });
    if (!Auth.userCan(req.user, tab)) return res.status(403).json({ error: 'You do not have access to this export.' });
    const username = req.user.username;
    await Auth.logEvent(req.user.id, username, 'export', `${source} (${format}) as "${filename}"`);
    const screenOrder = (r) => sortExportRows(r, req.body); // the table's on-screen sort, if any
    let rows;
    let pctCols = [];
    if (source === 'sql' || source === 'ask_result') {
      const v = validateAdHoc(sql);
      if (!v.ok) return res.status(400).json({ error: v.error });
      rows = await runQuery(capRows(v.sql, limit || 100000), {});
    } else if (source === 'growth_top_funds') {
      const q = Q.largestFundsAum(req.body.groupBy, req.body.date, req.body.excludeFunds, Q.normalizeUserFilter(req.body.userFilter));
      rows = (await runQuery(q.sql, q.params)).map(({ is_total, ...r }) => r);
    } else if (source === 'transactions') {
      const q = Q.transactions({ ...req.body.filters, limit: limit || 100000, offset: 0 });
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'churn_risk') {
      const r = await ML.churnPredictions(limit || 5000);
      rows = r.top;
    } else if (source === 'aum_history') {
      const q = Q.aumHistory(req.body.from, req.body.to, req.body.granularity);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'revenue_trend') {
      const q = Q.revenueTrend(req.body.from, req.body.to, req.body.granularity);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'revenue_trend_drill') {
      const q = Q.revenueTrendDrill(req.body.from, req.body.to, req.body.granularity, req.body.period);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'aum_history_drill') {
      const q = Q.aumHistoryDrill(req.body.start, req.body.end);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'top_investors') {
      const q = Q.topInvestors(req.body);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'product_performance') {
      const q = Q.productPerformance();
      rows = await runQuery(q.sql, q.params);
      pctCols = ['pct_change'];
    } else if (source === 'product_performance_detail') {
      const q = Q.productPerformanceDetail(req.body.asOf);
      const detail = screenOrder(await runQuery(q.sql, q.params));
      if (format === 'xlsx') return sendXlsxMulti(res, pivotPerformanceByType(detail), filename, username);
      if (format === 'pdf') {
        const buf = await PDF.fundPerformanceReport(pivotPerformanceByType(detail), { username });
        return sendPdf(res, buf, filename, username);
      }
      rows = detail;
    } else if (source === 'portfolio_full') {
      const { userId, sid, date, ccy } = req.body;
      if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
      const h = date ? Q.userHoldingsAsOf(sid, date) : Q.userHoldings(userId);
      const fx = await fxInfo(typeof date === 'string' ? date : (typeof asOfDate === 'string' ? asOfDate : null));
      const pq = Q.productPerformanceDetail();
      const [holdings, detail] = await Promise.all([
        runQuery(h.sql, h.params),
        runQuery(pq.sql, pq.params),
      ]);
      if (format === 'pdf') {
        const { includePerformance = true, columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        const perf = includePerformance ? pivotPerformanceByType(detail) : [];
        const buf = await PDF.portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy || 'IDR', fx });
        return sendPdf(res, buf, filename, username);
      }
      if (format === 'gsheet') {
        const { columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        return res.json(await SHEETS.portfolioReport({ contact, holdings }, { columns, username, mode: ccy || 'IDR', fx }));
      }
      const sheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
      if (format === 'xlsx') return sendXlsxMulti(res, sheets, filename, username);
      rows = sheets[0].rows; // CSV has no sheets, holdings only
    } else if (source === 'portfolio_fix_full') {
      // Same as portfolio_full, sourced from portfolio_fix instead of
      // portfolio_with_code for the as-of-date snapshot (see userHoldingsAsOfFix).
      const { userId, sid, date, ccy, excludeFunds } = req.body;
      if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
      const h = date ? Q.userHoldingsAsOfFix(sid, date) : Q.userHoldings(userId);
      const fx = await fxInfo(typeof date === 'string' ? date : (typeof asOfDate === 'string' ? asOfDate : null));
      const pq = Q.productPerformanceDetail();
      const [holdingsRaw, detail] = await Promise.all([
        runQuery(h.sql, h.params),
        runQuery(pq.sql, pq.params),
      ]);
      // Client-side checklist for excluding dust/unwanted holdings (e.g. a
      // leftover 1-unit balance) from the export without hiding them on screen.
      const holdings = Array.isArray(excludeFunds) && excludeFunds.length
        ? holdingsRaw.filter((r) => !excludeFunds.includes(r.fund))
        : holdingsRaw;
      if (format === 'pdf') {
        const { includePerformance = true, columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        const perf = includePerformance ? pivotPerformanceByType(detail) : [];
        const buf = await PDF.portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy || 'IDR', fx });
        return sendPdf(res, buf, filename, username);
      }
      if (format === 'gsheet') {
        const { columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        return res.json(await SHEETS.portfolioReport({ contact, holdings }, { columns, username, mode: ccy || 'IDR', fx }));
      }
      const fixSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
      if (format === 'xlsx') return sendXlsxMulti(res, fixSheets, filename, username);
      rows = fixSheets[0].rows; // CSV has no sheets, holdings only
    } else if (source === 'portfolio_tx_full') {
      // Same as portfolio_full, but holdings come from userHoldingsFromTx /
      // userHoldingsFromTxAsOf (avg_buy_price derived from the transaction ledger).
      const { userId, date, ccy, excludeFunds } = req.body;
      if (!userId) return res.status(400).json({ error: 'userId is required.' });
      const h = date ? Q.userHoldingsFromTxAsOf(userId, date) : Q.userHoldingsFromTx(userId);
      const fx = await fxInfo(typeof date === 'string' ? date : (typeof asOfDate === 'string' ? asOfDate : null));
      const pq = Q.productPerformanceDetail();
      const [holdingsRaw, detail] = await Promise.all([
        runQuery(h.sql, h.params),
        runQuery(pq.sql, pq.params),
      ]);
      const holdings = Array.isArray(excludeFunds) && excludeFunds.length
        ? holdingsRaw.filter((r) => !excludeFunds.includes(r.fund))
        : holdingsRaw;
      if (format === 'pdf') {
        const { includePerformance = true, columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        const perf = includePerformance ? pivotPerformanceByType(detail) : [];
        const buf = await PDF.portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy || 'IDR', fx });
        return sendPdf(res, buf, filename, username);
      }
      if (format === 'gsheet') {
        const { columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        return res.json(await SHEETS.portfolioReport({ contact, holdings }, { columns, username, mode: ccy || 'IDR', fx }));
      }
      const txSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
      if (format === 'xlsx') return sendXlsxMulti(res, txSheets, filename, username);
      rows = txSheets[0].rows; // CSV has no sheets, holdings only
    } else if (source === 'portfolio_sinvest_full') {
      // Same as portfolio_tx_full, but holdings come from the custodian feed
      // (sinvestHoldings / sinvestHoldingsAsOf) instead of main.transactions.
      const { userId, sid, date, ccy, excludeFunds } = req.body;
      if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
      const h = date ? Q.sinvestHoldingsAsOf(sid, date) : Q.sinvestHoldings(sid);
      const fx = await fxInfo(typeof date === 'string' ? date : (typeof asOfDate === 'string' ? asOfDate : null));
      const pq = Q.productPerformanceDetail();
      const [holdingsRawSi, detail] = await Promise.all([
        runQuery(h.sql, h.params),
        runQuery(pq.sql, pq.params),
      ]);
      const holdingsSi = Array.isArray(excludeFunds) && excludeFunds.length
        ? holdingsRawSi.filter((r) => !excludeFunds.includes(r.fund))
        : holdingsRawSi;
      if (format === 'pdf') {
        const { includePerformance = true, columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        const perf = includePerformance ? pivotPerformanceByType(detail) : [];
        const buf = await PDF.portfolioReport({ contact, holdings: holdingsSi }, perf, { columns, username, mode: ccy || 'IDR', fx });
        return sendPdf(res, buf, filename, username);
      }
      if (format === 'gsheet') {
        const { columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        return res.json(await SHEETS.portfolioReport({ contact, holdings: holdingsSi }, { columns, username, mode: ccy || 'IDR', fx }));
      }
      const siSheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdingsSi, ccy, fx) }, ...pivotPerformanceByType(detail)];
      if (format === 'xlsx') return sendXlsxMulti(res, siSheets, filename, username);
      rows = siSheets[0].rows; // CSV has no sheets, holdings only
    } else if (source === 'portfolio_explorer_full') {
      // Same shape/columns as portfolio_full, sourced from goal_snapshots as
      // of a given date instead of the live portfolios/bonus_portfolios
      // tables — always merged across goals, never split by goal, even
      // though the preview also offers a by-goal breakdown.
      const { userId, date, ccy } = req.body;
      if (!userId) return res.status(400).json({ error: 'userId is required.' });
      let asOfDate = date;
      if (!asOfDate) {
        const d = Q.goalLatestSnapshotDate(userId);
        const [row] = await runQuery(d.sql, d.params);
        asOfDate = row?.latest_date;
      }
      if (!asOfDate) return res.status(400).json({ error: 'No goal_snapshots found for this user.' });
      const h = Q.goalUserHoldings(userId, asOfDate);
      const fx = await fxInfo(typeof date === 'string' ? date : (typeof asOfDate === 'string' ? asOfDate : null));
      const pq = Q.productPerformanceDetail();
      const [holdings, detail] = await Promise.all([
        runQuery(h.sql, h.params),
        runQuery(pq.sql, pq.params),
      ]);
      if (format === 'pdf') {
        const { includePerformance = true, columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        const perf = includePerformance ? pivotPerformanceByType(detail) : [];
        const buf = await PDF.portfolioReport({ contact, holdings }, perf, { columns, username, mode: ccy || 'IDR', fx });
        return sendPdf(res, buf, filename, username);
      }
      if (format === 'gsheet') {
        const { columns } = req.body;
        const c = Q.userContact(userId);
        const [contact] = await runQuery(c.sql, c.params, { redact: false });
        return res.json(await SHEETS.portfolioReport({ contact, holdings }, { columns, username, mode: ccy || 'IDR', fx }));
      }
      const sheets = [{ name: 'Portfolio', rows: portfolioSheetRows(holdings, ccy, fx) }, ...pivotPerformanceByType(detail)];
      if (format === 'xlsx') return sendXlsxMulti(res, sheets, filename, username);
      rows = sheets[0].rows; // CSV has no sheets, holdings only
    } else if (source === 'explore') {
      const { dataset, filters } = req.body;
      const built = EX.buildExplore(dataset, { ...filters, limit: limit || 100000, offset: 0 });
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
      const q = Q.reconciliationDaily(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'revenue_detail' || source === 'revenue_v2_detail') {
      const q = source === 'revenue_detail'
        ? Q.revenueDetail(req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi)
        : Q.revenueV2Detail(req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi);
      const detail = await runQuery(q.sql, q.params);
      const { splitBy } = req.body; // 'fund' | 'mi' | undefined, xlsx only, one sheet per value
      if (format === 'xlsx' && (splitBy === 'fund' || splitBy === 'mi')) {
        return sendXlsxMulti(res, splitRowsBySheet(screenOrder(detail), splitBy === 'fund' ? 'fund_name' : 'mi_name'), filename, username);
      }
      rows = detail;
    } else if (source === 'revenue_summary') {
      const q = Q.revenueMonthlySummary(req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'revenue_v2_summary') {
      const q = Q.revenueV2MonthlySummary(req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'user_lifetime_users') {
      const q = Q.userLifetimeUsers(req.body.from, req.body.to, req.body.fund, req.body.mi, req.body.sid, limit || 100000);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'user_lifetime_summary') {
      const q = Q.userLifetimeSummary(req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'user_lifetime_detail') {
      if (!req.body.sid) return res.status(400).json({ error: 'sid is required.' });
      const q = Q.userLifetimeDetail(req.body.sid, req.body.from, req.body.to, req.body.granularity, req.body.fund, req.body.mi);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'campaign_revenue_detail') {
      const q = Q.campaignRevenueDetail(req.body.from, req.body.to, req.body.granularity, req.body.promo);
      const detail = await runQuery(q.sql, q.params);
      if (format === 'xlsx' && req.body.splitBy === 'promo') {
        return sendXlsxMulti(res, splitRowsBySheet(screenOrder(detail), 'promo_code'), filename, username);
      }
      rows = detail;
    } else if (source === 'campaign_revenue_campaigns') {
      const q = Q.campaignRevenueByCampaign(req.body.from, req.body.to, req.body.promo);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'campaign_revenue_summary') {
      const q = Q.campaignRevenueSummary(req.body.from, req.body.to, req.body.granularity, req.body.promo);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'remisier_revenue_detail' || source === 'remisier_revenue_summary') {
      const { field, code, from, to, granularity, portion } = req.body;
      if (!code) return res.status(400).json({ error: 'code is required.' });
      const args = [field, code, from, to, granularity, Number(portion) || 0];
      const q = source === 'remisier_revenue_detail' ? Q.remisierRevenueDetail(...args) : Q.remisierRevenueSummary(...args);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'remisier_revenue_pwc_detail' || source === 'remisier_revenue_pwc_summary') {
      const { field, code, from, to, granularity, portion } = req.body;
      if (!code) return res.status(400).json({ error: 'code is required.' });
      const args = [field, code, from, to, granularity, Number(portion) || 0];
      const q = source === 'remisier_revenue_pwc_detail' ? Q.remisierRevenuePwcDetail(...args) : Q.remisierRevenuePwcSummary(...args);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'remisier_transactions') {
      const referrerCodes = req.body.referrerCodes || [];
      const salesCodes = req.body.salesCodes || [];
      if (!referrerCodes.length && !salesCodes.length) return res.status(400).json({ error: 'At least one referrer_code or sales_code is required.' });
      const q = Q.remisierTransactions({ referrerCodes, salesCodes, type: req.body.type, status: req.body.status, from: req.body.from, to: req.body.to, limit: limit || 100000, offset: 0, sort: req.body.sort, dir: req.body.dir, amountMin: req.body.amountMin, amountMax: req.body.amountMax, currency: req.body.currency });
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'sinvest_transactions') {
      const q = Q.sinvestTransactions({ from: req.body.from, to: req.body.to, type: req.body.type, sid: req.body.sid, search: req.body.search, limit: limit || 100000, offset: 0, sort: req.body.sort, dir: req.body.dir, amountMin: req.body.amountMin, amountMax: req.body.amountMax });
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'users_transactions') {
      const { q: searchQ, type, status, fundId, fundName, promo, from, to, sort, dir, amountMin, amountMax, currency } = req.body;
      const q = Q.usersTransactions({ q: searchQ, type, status, fundId, fundName, promo, from, to, limit: limit || (format === 'pdf' ? PDF_MAX_ROWS + 1 : 100000), offset: 0, sort, dir, amountMin, amountMax, currency });
      rows = await runQuery(q.sql, q.params);
      if (format === 'pdf') {
        if (rows.length > PDF_MAX_ROWS) return res.status(400).json({ error: `Too many rows for a PDF (over ${PDF_MAX_ROWS}). Narrow the filters or date range, or use CSV/Excel.` });
        const label = [searchQ, fundName && `fund ${fundName}`, promo && `promo ${promo}`].filter(Boolean).join(', ')
          || ['all investors', type, from && to ? `${from} to ${to}` : from ? `from ${from}` : to ? `until ${to}` : ''].filter(Boolean).join(', ');
        const buf = await PDF.usersTransactionsReport(rows, { username, query: label });
        return sendPdf(res, buf, filename, username);
      }
    } else if (source === 'event_code_transactions') {
      const codes = req.body.codes || [];
      if (!codes.length) return res.status(400).json({ error: 'At least one code is required.' });
      const { field, type, status, from, to, sort, dir, amountMin, amountMax, currency } = req.body;
      const referrerCodes = field === 'referrer_code' ? codes : [];
      const salesCodes = field === 'referrer_code' ? [] : codes;
      const q = Q.remisierTransactions({ referrerCodes, salesCodes, type, status, from, to, limit: limit || 100000, offset: 0, sort, dir, amountMin, amountMax, currency });
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'hnwi_total') {
      if (!req.body.date) return res.status(400).json({ error: 'date is required.' });
      const q = Q.hnwiTotal(req.body.date, req.body.minAum, req.body.maxAum, limit || 5000);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'hnwi_by_fund') {
      if (!req.body.date) return res.status(400).json({ error: 'date is required.' });
      const q = Q.hnwiByFund(req.body.date, req.body.minAum, req.body.maxAum, req.body.minFundAum, req.body.maxFundAum, limit || 20000);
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
      if (!req.body.date) return res.status(400).json({ error: 'date is required.' });
      const q = Q.kalcerAmbassadorSummary(req.body.date, req.body.q);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'kalcer_referral_detail') {
      if (!req.body.date) return res.status(400).json({ error: 'date is required.' });
      const q = Q.kalcerReferralDetail(req.body.date, req.body.q);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'push_by_campaign') {
      const q = Q.pushByCampaign(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'push_by_platform') {
      const q = Q.pushByPlatform(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'marketing_funnel') {
      const q = Q.marketingFunnelByChannel(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'app_crash_issues') {
      const q = Q.appCrashIssues(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'app_perf_traces') {
      const q = Q.appPerfTraces(req.body.from, req.body.to);
      rows = await runQuery(q.sql, q.params);
    } else if (source === 'referral_program_detail' || source === 'referral_program_alt_detail') {
      const q = Q.referralProgramDetail(req.body.from, req.body.to, source === 'referral_program_alt_detail' ? 'verified_at' : 'created_at');
      rows = computeReferralEligibility(await runQuery(q.sql, q.params));
    } else if (source === 'referral_program_invited' || source === 'referral_program_alt_invited') {
      const q = Q.referralInvitedUsers(req.body.from, req.body.to, source === 'referral_program_alt_invited');
      rows = await runQuery(q.sql, q.params);
    } else {
      return res.status(400).json({ error: 'Unknown export source.' });
    }
    rows = screenOrder(rows);
    if (format === 'xlsx') return sendXlsx(res, rows, filename, username, pctCols);
    if (format === 'txt') return sendTxt(res, rows, filename, username);
    return sendCsv(res, rows, filename, username);
  }));

  // Bulk export (Portfolio tabs): same 5 portfolio sources as /api/export
  // above, combined across a list of investors instead of just one — CSV rows
  // tagged with SID/name, XLSX one sheet per investor, PDF one document with
  // one page per investor. "Separate files" mode needs no server support: the
  // frontend just calls /api/export once per investor, like clicking Export
  // N times, so it isn't handled here.
  const BATCH_HOLDINGS_QUERY = {
    portfolio_full: (u) => (u.date ? Q.userHoldingsAsOf(u.sid, u.date) : Q.userHoldings(u.userId)),
    portfolio_fix_full: (u) => (u.date ? Q.userHoldingsAsOfFix(u.sid, u.date) : Q.userHoldings(u.userId)),
    portfolio_tx_full: (u) => (u.date ? Q.userHoldingsFromTxAsOf(u.userId, u.date) : Q.userHoldingsFromTx(u.userId)),
    portfolio_sinvest_full: (u) => (u.date ? Q.sinvestHoldingsAsOf(u.sid, u.date) : Q.sinvestHoldings(u.sid)),
  };
  const BATCH_MAX_USERS = 50;
  // Shared by /api/export/batch and /api/portfolio/bulk-summary below — both
  // need the same {contact, holdings} per investor, just rendered differently
  // (a file vs. an aggregated JSON preview).
  async function fetchBatchEntries(source, users) {
    const validUsers = users.filter((u) => u.userId);
    const c = Q.userContactBatch(validUsers.map((u) => u.userId));
    const [contactRows, holdingsResults] = await Promise.all([
      runQuery(c.sql, c.params, { redact: false }),
      Promise.all(validUsers.map(async (u) => {
        if (source === 'portfolio_explorer_full') {
          let asOfDate = u.date;
          if (!asOfDate) {
            const d = Q.goalLatestSnapshotDate(u.userId);
            const [row] = await runQuery(d.sql, d.params);
            asOfDate = row?.latest_date;
          }
          if (!asOfDate) return null; // no goal_snapshots for this investor, skip rather than fail the whole batch
          const h = Q.goalUserHoldings(u.userId, asOfDate);
          return runQuery(h.sql, h.params);
        }
        const h = BATCH_HOLDINGS_QUERY[source](u);
        return runQuery(h.sql, h.params);
      })),
    ]);
    const contactByUserId = new Map(contactRows.map((row) => [row.user_id, row]));
    const entries = [];
    validUsers.forEach((u, i) => {
      const holdings = holdingsResults[i];
      if (holdings === null) return;
      entries.push({ contact: contactByUserId.get(u.userId) || { sid: u.sid, name: u.sid }, holdings });
    });
    return entries;
  }
  // Common validation for both batch routes: unknown/unauthorized source,
  // empty or oversized user list, or a source batch export doesn't support.
  function validateBatchRequest(source, users) {
    const tab = EXPORT_SOURCE_TAB[source];
    if (!tab) return { error: 'Unknown export source.', status: 400 };
    if (!Array.isArray(users) || !users.length) return { error: 'users is required.', status: 400 };
    if (users.length > BATCH_MAX_USERS) return { error: `Pick ${BATCH_MAX_USERS} investors or fewer.`, status: 400 };
    if (source !== 'portfolio_explorer_full' && !BATCH_HOLDINGS_QUERY[source]) return { error: 'Not supported for this source.', status: 400 };
    return { tab };
  }
  app.post('/api/export/batch', handler(async (req, res) => {
    const { source, format = 'xlsx', filename = 'portfolio_batch', users, columns, ccy, date } = req.body || {};
    const v = validateBatchRequest(source, users);
    if (v.error) return res.status(v.status).json({ error: v.error });
    if (!Auth.userCan(req.user, v.tab)) return res.status(403).json({ error: 'You do not have access to this export.' });
    const username = req.user.username;
    await Auth.logEvent(req.user.id, username, 'export', `${source} batch (${format}) x${users.length} as "${filename}"`);

    const [entries, fx] = await Promise.all([fetchBatchEntries(source, users), fxInfo(date)]);
    if (!entries.length) return res.status(400).json({ error: 'No exportable data found for the selected investors.' });

    // Portfolio-only, no fund-performance pages — same call as bulk export
    // makes for a single investor (see /api/export's portfolio_full etc.):
    // a list of investors' holdings, not a full fund-performance report.
    if (format === 'pdf') {
      const buf = await PDF.portfolioReportBatch(entries, [], { columns, username, mode: ccy || 'IDR', fx });
      return sendPdf(res, buf, filename, username);
    }
    if (format === 'xlsx') {
      const seen = new Set();
      const sheets = entries.map((e, i) => {
        let name = String(e.contact.sid || e.contact.name || `Investor ${i + 1}`).slice(0, 31);
        if (seen.has(name)) name = `${name.slice(0, 27)}(${i + 1})`;
        seen.add(name);
        return { name, rows: portfolioSheetRows(e.holdings, ccy, fx) };
      });
      return sendXlsxMulti(res, sheets, filename, username);
    }
    const rows = entries.flatMap((e) => portfolioSheetRows(e.holdings, ccy, fx).map((row) => ({ SID: e.contact.sid, Name: e.contact.name, ...row })));
    return sendCsv(res, rows, filename, username);
  }));

  // Bulk export "Preview summary": same investor list as the batch export
  // above, aggregated instead of written to a file — total AUM, holdings
  // summed by fund, and each investor's own AUM — so an admin can sanity-check
  // a selection before spending an export on it.
  app.post('/api/portfolio/bulk-summary', handler(async (req, res) => {
    const { source, users } = req.body || {};
    const v = validateBatchRequest(source, users);
    if (v.error) return res.status(v.status).json({ error: v.error });
    if (!Auth.userCan(req.user, v.tab)) return res.status(403).json({ error: 'You do not have access to this section.' });
    const entries = await fetchBatchEntries(source, users);
    if (!entries.length) return res.status(400).json({ error: 'No holdings data found for the selected investors.' });
    res.json(aggregateBulkHoldings(entries));
  }));

  // Send statement preview: same holdings/transactions the PDFs would
  // contain, as JSON, so the admin can sanity-check before sending. Reuses
  // the exact query builders /api/statement/email attaches as PDFs.
  app.get('/api/statement/preview', requireTab('send-statement'), handler(async (req, res) => {
    const { userId, sid, sendPortfolio, portfolioDate, sendStatement, statementMonth } = req.query;
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
    const result = {};
    if (sendPortfolio === 'true') {
      const h = portfolioDate ? Q.userHoldingsAsOfFix(sid, portfolioDate) : Q.userHoldings(userId);
      result.holdings = await runQuery(h.sql, h.params);
    }
    if (sendStatement === 'true') {
      const [year, month] = String(statementMonth || '').split('-').map(Number);
      if (!year || !month) return res.status(400).json({ error: 'statementMonth is required (YYYY-MM).' });
      const from = `${year}-${String(month).padStart(2, '0')}-01`;
      const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      const t = Q.userTransactions(userId, from, to);
      result.transactions = await runQuery(t.sql, t.params);
    }
    res.json(result);
  }));

  // Send statement: email an investor their portfolio (holdings only, no
  // fund performance) and/or their monthly transaction e-statement, as one
  // email with 1-2 PDF attachments. Separate tool from Portfolio (PWC).
  app.post('/api/statement/email', requireTab('send-statement'), handler(async (req, res) => {
    const {
      userId, sid, sendPortfolio, portfolioDate, sendStatement, statementMonth, subject, body,
    } = req.body || {};
    if (!userId || !sid) return res.status(400).json({ error: 'userId and sid are required.' });
    if (!sendPortfolio && !sendStatement) return res.status(400).json({ error: 'Pick at least one document to send.' });

    const username = req.user.username;
    const c = Q.userContact(userId);
    const [contact] = await runQuery(c.sql, c.params, { redact: false });
    if (!contact?.email) return res.status(400).json({ error: 'This investor has no email on file.' });

    let attachments;
    try {
      attachments = await buildStatementAttachments({ userId, sid, contact, sendPortfolio, portfolioDate, sendStatement, statementMonth, username });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }

    const senderEmail = process.env.SMTP_FROM_STATEMENT || 'estatement@sayakaya.id';
    await Mail.sendStatementEmail({
      to: contact.email, subject, body, name: contact.name, attachments, from: senderEmail,
      log: {
        category: 'statement', source: 'manual', sentBy: username, userId, sid,
        description: `${statementDocsLabel({ sendPortfolio, portfolioDate, sendStatement, statementMonth })} for ${PDF.val(contact.name) || sid}`,
      },
    });
    const sent = [sendPortfolio && 'portfolio', sendStatement && 'tx-statement'].filter(Boolean).join('+');
    const recipient = `${PDF.val(contact.name) || sid} (SID ${sid}, ${contact.email})`;
    await Auth.logEvent(req.user.id, username, 'email_pdf', `send-statement (${sent}) to ${recipient}`);
    res.json({ ok: true, to: contact.email });
  }));

  // Send statement (batch): resolves a pasted list of emails/SIDs to
  // investors, then sends each their own portfolio/e-statement — same
  // subject/body, own PDFs and own birthdate-derived password. One email per
  // recipient (Promise.allSettled, same convention as /api/fund-performance/email)
  // so one bad recipient doesn't block the rest of the list.
  app.post('/api/statement/email-batch', requireTab('send-statement'), handler(async (req, res) => {
    const {
      identifiers, sendPortfolio, portfolioDate, sendStatement, statementMonth, subject, body,
    } = req.body || {};
    const idList = [...new Set((Array.isArray(identifiers) ? identifiers : []).map((s) => String(s).trim()).filter(Boolean))];
    if (!idList.length) return res.status(400).json({ error: 'At least one email or SID is required.' });
    // The UI sends more than 10 through the queue; a direct call has no retry or timeout cover.
    if (idList.length > 50) return res.status(400).json({ error: 'At most 50 recipients per direct send. Use a scheduled or queued send for more.' });
    if (!sendPortfolio && !sendStatement) return res.status(400).json({ error: 'Pick at least one document to send.' });
    if (sendStatement && !/^\d{4}-\d{2}$/.test(statementMonth || '')) return res.status(400).json({ error: 'statementMonth is required (YYYY-MM).' });

    const username = req.user.username;
    const r = Q.usersByIdentifiers(idList);
    const matches = await runQuery(r.sql, r.params, { redact: false });
    const byKey = new Map();
    matches.forEach((m) => {
      const sid = PDF.val(m.sid); const email = PDF.val(m.email);
      if (sid) byKey.set(String(sid).toLowerCase(), m);
      if (email) byKey.set(String(email).toLowerCase(), m);
    });
    const notFound = idList.filter((id) => !byKey.has(id.toLowerCase()));
    // Same investor may have been pasted twice (SID and email both) — send once.
    const matched = [...new Map(idList.filter((id) => byKey.has(id.toLowerCase()))
      .map((id) => byKey.get(id.toLowerCase()))
      .map((m) => [m.user_id, m])).values()];
    // The exclusion list applies to batch sends too (a single send still goes out).
    const ex = await Sched.exclusionSet('statement');
    const onList = (m) => Sched.isExcluded(ex, { email: PDF.val(m.email), sid: PDF.val(m.sid) });
    const excluded = matched.filter(onList).map((m) => PDF.val(m.sid) || PDF.val(m.email));
    const users = matched.filter((m) => !onList(m));

    const senderEmail = process.env.SMTP_FROM_STATEMENT || 'estatement@sayakaya.id';
    const results = await Promise.allSettled(users.map(async (m) => {
      const userId = m.user_id; const sid = PDF.val(m.sid);
      const c = Q.userContact(userId);
      const [contact] = await runQuery(c.sql, c.params, { redact: false });
      if (!contact?.email) throw new Error('no email on file');
      const attachments = await buildStatementAttachments({ userId, sid, contact, sendPortfolio, portfolioDate, sendStatement, statementMonth, username });
      await Mail.sendStatementEmail({
        to: contact.email, subject, body, name: contact.name, attachments, from: senderEmail,
        log: {
          category: 'statement', source: 'batch', sentBy: username, userId, sid,
          description: `${statementDocsLabel({ sendPortfolio, portfolioDate, sendStatement, statementMonth })} for ${PDF.val(contact.name) || sid}`,
        },
      });
      return { sid, email: contact.email };
    }));

    const sent = [], failed = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') sent.push(result.value);
      else failed.push({ sid: PDF.val(users[i].sid), error: result.reason.message });
    });

    const sentDesc = [sendPortfolio && 'portfolio', sendStatement && 'tx-statement'].filter(Boolean).join('+');
    await Auth.logEvent(req.user.id, username, 'email_pdf',
      `send-statement batch (${sentDesc}) to ${sent.length} recipient(s)${failed.length ? `, ${failed.length} failed` : ''}${notFound.length ? `, not found: ${notFound.join(', ')}` : ''}${excluded.length ? `, excluded: ${excluded.join(', ')}` : ''}`);

    res.json({ ok: true, sent, failed, notFound, excluded });
  }));

  // Send history for the Send Statement tab itself — not the superuser-only
  // Activity log, so any user with access to this tab can see who sent what,
  // to whom, and when (their own sends and everyone else's on this tool).
  app.get('/api/statement/log', requireTab('send-statement'), handler(async (_req, res) => {
    const rows = await Auth.listAuditLog({ action: 'email_pdf', limit: 100 });
    res.json(rows);
  }));

  // Send fund performance: broadcast the Reksa Dana Update PDF to a
  // picked/pasted list of email addresses — one email per recipient, so one
  // bad address doesn't block the rest of the list. Separate tool from Send
  // statement, which is scoped to a single investor's own documents.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  app.post('/api/fund-performance/email', requireTab('send-fund-performance'), handler(async (req, res) => {
    const { to, subject, body, asOf } = req.body || {};
    const fundFilter = normalizeFundFilter(req.body?.fundFilter);
    const listed = [...new Set((Array.isArray(to) ? to : []).map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
    if (!listed.length) return res.status(400).json({ error: 'At least one recipient email is required.' });
    const bad = listed.find((e) => !EMAIL_RE.test(e));
    if (bad) return res.status(400).json({ error: `Invalid email address: ${bad}` });
    const ex = await Sched.exclusionSet('fund_performance');
    const excluded = listed.filter((e) => ex.has(e));
    const recipients = listed.filter((e) => !ex.has(e));
    if (!recipients.length) return res.status(400).json({ error: 'Everyone on this list is on the exclusion list.' });

    const username = req.user.username;
    let buf;
    try {
      buf = await buildFundPerformancePdf({ asOf, fundFilter, username });
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    const attachments = [{ filename: `Reksa_Dana_Update${asOf ? `_${asOf}` : ''}.pdf`, content: buf }];

    const senderEmail = process.env.SMTP_FROM_FUND_PERFORMANCE || 'hi@sayakaya.id';
    const results = await Promise.allSettled(
      recipients.map((email) => Mail.sendStatementEmail({
        to: email, subject, body, attachments, from: senderEmail,
        log: {
          category: 'fund_performance', source: recipients.length > 1 ? 'batch' : 'manual', sentBy: username,
          description: `Reksa Dana Update PDF${asOf ? ` as of ${asOf}` : ''} (${fundScopeLabel(fundFilter)})`,
        },
      })),
    );
    const sent = [], failed = [];
    results.forEach((r, i) => (r.status === 'fulfilled' ? sent : failed).push(recipients[i]));

    await Auth.logEvent(req.user.id, username, 'email_fund_performance',
      `fund-performance (${fundScopeLabel(fundFilter)}) to ${sent.length} recipient(s): ${sent.join(', ')}${failed.length ? `, failed: ${failed.join(', ')}` : ''}`);

    if (!sent.length) return res.status(502).json({ error: 'All sends failed. Check the SMTP configuration.' });
    res.json({ ok: true, sent, failed, excluded });
  }));

  // Send history for this tab, same convention as /api/statement/log.
  app.get('/api/fund-performance/log', requireTab('send-fund-performance'), handler(async (_req, res) => {
    const rows = await Auth.listAuditLog({ action: 'email_fund_performance', limit: 100 });
    res.json(rows);
  }));

  // Scheduled/automated sending
  // Shared by Send statement ('statement') and Send fund performance
  // ('fund_performance') — see server/schedules.js for the actual scheduling,
  // OTP, and recipient-resolution logic. A schedule only ever gets created
  // through the OTP request/confirm pair below; there's no direct "create"
  // endpoint, by design — see the OTP note on requestOtp().
  const SCHEDULE_KIND_TAB = { statement: 'send-statement', fund_performance: 'send-fund-performance' };
  const requireScheduleKindTab = (req, res, next) => {
    const tab = SCHEDULE_KIND_TAB[req.body?.kind || req.query?.kind];
    if (!tab) return res.status(400).json({ error: 'kind must be "statement" or "fund_performance".' });
    return requireTab(tab)(req, res, next);
  };
  // Pause/resume/delete don't carry `kind` in the request — either sending
  // tab is accepted, matching how requireAnyRemisier treats its own pair of
  // tabs as one shared tool.
  const requireEitherScheduleTab = (req, res, next) => {
    if (Auth.userCan(req.user, 'send-statement') || Auth.userCan(req.user, 'send-fund-performance')) return next();
    res.status(403).json({ error: 'You do not have access to this section.' });
  };

  app.post('/api/schedules/preview', requireScheduleKindTab, handler(async (req, res) => {
    const { kind, recipientType, recipientEmail, recipientList } = req.body || {};
    if (!recipientType) return res.status(400).json({ error: 'recipientType is required.' });
    res.json(await Sched.previewRecipientCount({ kind, recipientType, recipientEmail, recipientList }));
  }));

  // Validates the config and emails a 6-digit code to the confirmation
  // email. Nothing is scheduled yet — the full config is held in
  // dashboard_schedule_otps until confirmed (or it expires in 10 minutes).
  app.post('/api/schedules/otp/request', requireScheduleKindTab, handler(async (req, res) => {
    const {
      kind, recipientType, recipientEmail, recipientList, sendPortfolio, sendStatement,
      subject, body, frequency, dayOfWeek, dayOfMonth, runTime, endDate, confirmationEmail,
    } = req.body || {};
    // A group send from Batch send (frequency 'once') keeps the form's month / NAV date.
    const once = frequency === 'once';
    const statementMonth = once && req.body.statementMonth ? String(req.body.statementMonth) : null;
    const navAsOf = once && req.body.navAsOf ? String(req.body.navAsOf) : null;
    if (!recipientType) return res.status(400).json({ error: 'recipientType is required.' });
    if (!frequency) return res.status(400).json({ error: 'frequency is required.' });
    if (statementMonth && !/^\d{4}-\d{2}$/.test(statementMonth)) return res.status(400).json({ error: 'statementMonth must be YYYY-MM.' });
    if (navAsOf && !/^\d{4}-\d{2}-\d{2}$/.test(navAsOf)) return res.status(400).json({ error: 'navAsOf must be YYYY-MM-DD.' });
    if (kind === 'statement' && !sendPortfolio && !sendStatement) {
      return res.status(400).json({ error: 'Pick at least one document to send.' });
    }
    const { count } = await Sched.previewRecipientCount({ kind, recipientType, recipientEmail, recipientList });
    if (!count) return res.status(400).json({ error: 'No recipients matched, nothing would be sent.' });

    const otpId = await Sched.requestOtp({
      kind, recipientType, recipientEmail, recipientList, sendPortfolio, sendStatement,
      fundFilter: kind === 'fund_performance' ? normalizeFundFilter(req.body.fundFilter) : null,
      subject, body, frequency, dayOfWeek, dayOfMonth, runTime, endDate: once ? null : endDate, confirmationEmail,
      statementMonth, navAsOf, userId: req.user.id, username: req.user.username,
    });
    res.json({ ok: true, otpId, recipientCount: count });
  }));

  // Verifying the code here is what actually creates the schedule.
  app.post('/api/schedules/otp/confirm', requireEitherScheduleTab, handler(async (req, res) => {
    const { otpId, code } = req.body || {};
    if (!otpId || !code) return res.status(400).json({ error: 'otpId and code are required.' });
    const job = await Sched.confirmOtp(otpId, code);
    await Auth.logEvent(req.user.id, req.user.username, 'schedule_create',
      `created ${job.kind} schedule (${job.frequency}) to ${job.recipient_type}, confirmed via ${job.confirmation_email}`);
    res.json({ ok: true, job });
  }));

  app.get('/api/schedules', requireScheduleKindTab, handler(async (req, res) => {
    res.json(await Sched.listJobs(req.query.kind));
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
  app.get('/api/schedules/:id/detail', requireEitherScheduleTab, handler(async (req, res) => {
    const job = await Sched.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Schedule not found.' });
    let queue = await Sched.listQueue(req.params.id);

    // Before the first run, dashboard_schedule_queue has nothing yet — resolve
    // the same recipient list enqueueJob() would, live, so "who would this
    // reach" is answerable before the schedule ever fires.
    let preview = false;
    if (!queue.length) {
      const { recipients } = await Sched.resolveSendable({
        kind: job.kind, recipientType: job.recipient_type,
        recipientEmail: job.recipient_email, recipientList: job.recipient_list,
      });
      queue = recipients.map((r) => ({ recipient_email: r.email, recipient_user_id: r.userId, recipient_sid: r.sid, status: null, error: null, processed_at: null }));
      preview = true;
    }

    // Recurring schedules create a fresh queue row per recipient every run,
    // so a job that's fired for a year could have hundreds of rows per
    // person. Collapse to one row per recipient — most recent send — with a
    // rollup of how many times it's gone out, instead of a growing,
    // unreadable per-occurrence log.
    const groups = new Map();
    for (const r of queue) {
      const key = r.recipient_email || r.recipient_user_id || r.id;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    queue = [...groups.values()].map((rows) => ({
      ...rows[0], // listQueue orders created_at desc, so rows[0] is the latest
      sent_count: rows.filter((x) => x.status === 'sent').length,
      failed_count: rows.filter((x) => x.status === 'failed').length,
    }));

    const userIds = [...new Set(queue.map((r) => r.recipient_user_id).filter(Boolean))];
    let recapByUser = {};
    if (userIds.length) {
      const [year, month] = previousMonthYYYYMM().split('-').map(Number);
      const from = `${year}-${String(month).padStart(2, '0')}-01`;
      const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
      const q = Q.scheduleRecipientRecap(userIds, from, to);
      const rows = await runQuery(q.sql, q.params);
      recapByUser = Object.fromEntries(rows.map((r) => [r.user_id, r]));
    }

    const recipients = queue.map((r) => {
      const recap = r.recipient_user_id ? recapByUser[r.recipient_user_id] : null;
      return {
        email: r.recipient_email,
        sid: r.recipient_sid || (recap && PDF.val(recap.sid)) || null,
        name: recap ? PDF.val(recap.name) : null,
        status: r.status,
        error: r.error,
        processed_at: r.processed_at,
        sent_count: r.sent_count,
        failed_count: r.failed_count,
        has_portfolio: recap ? recap.has_portfolio : null,
        had_transaction_last_month: recap ? recap.had_transaction_last_month : null,
      };
    });
    res.json({ job, recipients, preview });
  }));

  app.patch('/api/schedules/:id', requireEitherScheduleTab, handler(async (req, res) => {
    const { status } = req.body || {};
    if (status !== 'active' && status !== 'paused') return res.status(400).json({ error: 'status must be "active" or "paused".' });
    const job = await Sched.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Schedule not found.' });
    if (!Auth.userCan(req.user, SCHEDULE_KIND_TAB[job.kind])) return res.status(403).json({ error: 'You do not have access to this schedule kind.' });
    const updated = status === 'active' ? await Sched.resumeJob(req.params.id) : await Sched.setJobStatus(req.params.id, status);
    await Auth.logEvent(req.user.id, req.user.username, 'schedule_update', `${status === 'paused' ? 'paused' : 'resumed'} ${job.kind} schedule ${job.id}`);
    res.json({ ok: true, job: updated });
  }));

  // Exclusion list (both Send tabs share it)
  const EXCLUSION_SCOPES = ['all', 'statement', 'fund_performance'];
  app.get('/api/send-exclusions', requireEitherScheduleTab, handler(async (_req, res) => {
    res.json(await Sched.listExclusions());
  }));

  // identifiers: emails and/or SIDs. Each is looked up in BigQuery so the list
  // shows who it is; an email that is no investor is kept as is, an unknown
  // SID is refused.
  app.post('/api/send-exclusions', requireEitherScheduleTab, handler(async (req, res) => {
    const identifiers = Array.isArray(req.body?.identifiers) ? req.body.identifiers : [];
    const scope = String(req.body?.scope || 'all');
    const reason = String(req.body?.reason || '').trim().slice(0, 300) || null;
    if (!EXCLUSION_SCOPES.includes(scope)) return res.status(400).json({ error: 'scope must be all, statement, or fund_performance.' });
    if (!identifiers.length) return res.status(400).json({ error: 'Add at least one email or SID.' });
    if (identifiers.length > 1000) return res.status(400).json({ error: 'At most 1,000 at a time.' });
    const { entries, invalid } = await Sched.exclusionEntries(identifiers);
    const added = entries.length ? await Sched.addExclusions(entries, scope, reason, req.user.username) : [];
    if (added.length) {
      await Auth.logEvent(req.user.id, req.user.username, 'exclusion_add',
        `excluded from ${scope}: ${added.map((e) => e.sid || e.email || e.identifier).join(', ')}${reason ? ` (${reason})` : ''}`);
    }
    res.json({ ok: true, added: added.length, invalid });
  }));

  app.delete('/api/send-exclusions/:id', requireEitherScheduleTab, handler(async (req, res) => {
    const removed = await Sched.removeExclusion(req.params.id);
    if (!removed) return res.status(404).json({ error: 'Not on the exclusion list.' });
    await Auth.logEvent(req.user.id, req.user.username, 'exclusion_remove', `removed from the exclusion list: ${removed.sid || removed.email || removed.identifier}`);
    res.json({ ok: true });
  }));

  app.delete('/api/schedules/:id', requireEitherScheduleTab, handler(async (req, res) => {
    const job = await Sched.getJob(req.params.id);
    if (!job) return res.status(404).json({ error: 'Schedule not found.' });
    if (!Auth.userCan(req.user, SCHEDULE_KIND_TAB[job.kind])) return res.status(403).json({ error: 'You do not have access to this schedule kind.' });
    await Sched.deleteJob(req.params.id);
    await Auth.logEvent(req.user.id, req.user.username, 'schedule_delete', `deleted ${job.kind} schedule ${job.id}`);
    res.json({ ok: true });
  }));

  // Email recap: every email this app sends (server/email-log.js) and the
  // delivery/open/click events SES reports back for it
  app.get('/api/email-recap/summary', requireTab('email-recap'), handler(async (req, res) => {
    const { from, to, category, source } = req.query;
    if (!from || !to) return res.status(400).json({ error: 'from and to are required.' });
    res.json(await EmailLog.recap({ from, to, category, source }));
  }));
  app.get('/api/email-recap/log', requireTab('email-recap'), handler(async (req, res) => {
    res.json(await EmailLog.list(req.query));
  }));
  app.get('/api/email-recap/log/:id/events', requireTab('email-recap'), handler(async (req, res) => {
    res.json(await EmailLog.events(req.params.id));
  }));

  // SES -> SNS -> here. SNS can't send a Bearer token, so this sits outside
  // the session gate and checks a shared secret in the subscription URL
  // instead (?key=SES_WEBHOOK_SECRET), same idea as the cron routes below.
  // SNS posts text/plain, which the app-wide JSON parser skips.
  // ponytail: URL secret only, add SNS message-signature verification if the URL ever leaks into a shared place.
  app.post('/api/webhooks/ses', express.text({ type: '*/*', limit: '256kb' }), handler(async (req, res) => {
    const expected = process.env.SES_WEBHOOK_SECRET;
    if (!expected) return res.status(500).json({ error: 'SES_WEBHOOK_SECRET is not configured on the server.' });
    if (!EmailLog.secretMatches(req.query.key, expected)) return res.status(401).json({ error: 'Unauthorized.' });
    const r = await EmailLog.handleSnsMessage(req.body);
    res.status(r.status).json(r.body);
  }));

  // Scheduled-send execution: invoked by an external scheduler on a
  // timer (Netlify Scheduled Function today, GCP Cloud Scheduler after a
  // migration, or literally cron+curl) — never by a dashboard session, so it
  // sits outside the /api Bearer-token gate above and checks its own shared
  // secret instead. Safe to call more often than jobs actually come due:
  // it's a no-op when nothing is due and nothing is queued.
  app.post('/api/cron/run-due-schedules', handler(async (req, res) => {
    const expected = process.env.CRON_SECRET;
    if (!expected) return res.status(500).json({ error: 'CRON_SECRET is not configured on the server.' });
    if (!EmailLog.secretMatches(req.get('x-cron-key'), expected)) return res.status(401).json({ error: 'Unauthorized.' });
    res.json(await Sched.runDueJobs());
  }));

  // Scheduled ML retraining: same external-scheduler shape as the cron
  // route above (Netlify Scheduled Function, monthly — see netlify.toml),
  // just a different job. Kept as its own route/secret check rather than
  // folding into run-due-schedules so the two can be scheduled independently.
  app.post('/api/cron/retrain-models', handler(async (req, res) => {
    const expected = process.env.CRON_SECRET;
    if (!expected) return res.status(500).json({ error: 'CRON_SECRET is not configured on the server.' });
    if (!EmailLog.secretMatches(req.get('x-cron-key'), expected)) return res.status(401).json({ error: 'Unauthorized.' });
    const result = await MLTrain.retrainModels();
    const detail = result.steps.map((s) => `${s.step}: ${s.ok ? 'ok' : `failed (${s.error})`}`).join('; ');
    await Auth.logEvent(null, 'cron', 'ml_retrain', detail);
    res.json(result);
  }));

  // Static frontend (standalone hosts only)
  if (serveStatic) {
    const pub = path.join(__dirname, '..', 'public');
    app.use(express.static(pub));
    app.get('*', (_req, res) => res.sendFile(path.join(pub, 'index.html')));
  }

  return app;
}

module.exports = { createApp };
