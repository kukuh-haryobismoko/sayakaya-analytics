// Ported from server/mail.js, using npm:nodemailer (same version pin as
// package.json). If you change the email wording/layout, change it in
// server/mail.js too (or vice versa) — the two are not auto-synced.
import { Buffer } from 'node:buffer';
import LOGO_HORIZONTAL_BASE64 from './logo-horizontal.ts';
import * as EmailLog from './email-log.ts';

const LOGO_BUFFER = Buffer.from(LOGO_HORIZONTAL_BASE64, 'base64');
const LOGO_CID = 'sayakaya-horizontal-logo';

// nodemailer loads on the first send, not at import time, so requests that
// never send mail don't pay for it on a cold start.
// deno-lint-ignore no-explicit-any
let transport: any = null;
async function getTransport() {
  if (!transport) {
    const { default: nodemailer } = await import('npm:nodemailer@9.0.6');
    transport = nodemailer.createTransport({
      host: Deno.env.get('SMTP_HOST'),
      port: Number(Deno.env.get('SMTP_PORT') || 587),
      secure: Number(Deno.env.get('SMTP_PORT')) === 465, // 587 = STARTTLS, 465 = implicit TLS
      auth: { user: Deno.env.get('SMTP_USER'), pass: Deno.env.get('SMTP_PASS') },
    });
  }
  return transport;
}

// Fallback text used only when a caller doesn't pass its own subject/body —
// the "Send statement" tab's compose modal always sends edited text
// (public/app.js: defaultStatementEmail), so this mainly covers scripts.
function defaultSubject(): string {
  return `Laporan Sayakaya, ${new Date().toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })}`;
}
// Indonesian twin of public/app.js's defaultStatementEmail, kept in sync by hand.
const PDF_PASSWORD_NOTE = 'Untuk membuka file terlampir, silakan masukkan tanggal lahir Anda dengan format DDMMYYYY (contoh: jika lahir tanggal 15 Januari 1990, masukkan 15011990).';
function defaultBody({ name }: { name?: string }): string {
  return `Yth. Bapak/Ibu ${name || 'Investor'},\n\nBersama email ini kami sampaikan laporan Anda dari PT Sayakaya Lahir Batin.\n\n${PDF_PASSWORD_NOTE}\n\nHormat kami,\nSayaKaya`;
}

const escapeHtml = (s: string): string =>
  String(s).replace(/[&<>"]/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' } as Record<string, string>)[c]));

// Same disclosures as the PDF statements themselves (pdf.ts DISCLAIMER/
// OJK_LINE), in English, plus the licensing line every regulated APERD email
// should carry — mirrors the moomoo statement-email layout this was modeled
// after (logo header, body, regulatory footer).
const FOOTER_HTML = `
  <p style="margin:0 0 10px">Mutual fund distribution services are offered through PT Sayakaya Lahir Batin, a Mutual Fund Selling Agent (Agen Penjual Efek Reksa Dana / APERD) registered with and supervised by the Financial Services Authority of Indonesia (Otoritas Jasa Keuangan / OJK), registration number KEP-17/PM.21/2021.</p>
  <p style="margin:0 0 10px">Investments in mutual funds carry risk, including possible loss of principal. Net Asset Value (NAV) may fluctuate, and past performance is not indicative of future results. No content in this email or its attachments constitutes investment advice, a recommendation, or a solicitation to buy or sell any security.</p>
  <p style="margin:0 0 10px">This document is prepared by PT Sayakaya Lahir Batin for the recipient's use only and is not a substitute for the official report issued by the Custodian Bank; in the event of any discrepancy, the Custodian Bank's report shall prevail. This document is system-generated and does not require a signature.</p>
  <p style="margin:0">Questions about this document? Contact us at <a href="mailto:hi@sayakaya.id" style="color:#1e2a4a">hi@sayakaya.id</a>.</p>
`;

// Body text -> HTML. Markup: **bold**, `code`, "- " bullets, "> " quote, a
// whole line in _italics_, emails become mailto links. Blank line = paragraph.
const stripMarkup = (s: string): string => s.replace(/\*\*|`/g, '').replace(/^> /gm, '').replace(/^_(.+)_$/gm, '$1');
function bodyToHtml(body: string): string {
  const inline = (s: string) => escapeHtml(s).replace(/^_(.+)_$/, '<i>$1</i>').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')
    .replace(/`(.+?)`/g, '<code style="background:#f1efe8;color:#c2410c;padding:1px 5px;border-radius:4px">$1</code>')
    .replace(/([\w.+-]+@[\w-]+\.[\w.-]+)/g, '<a href="mailto:$1" style="color:#1e2a4a">$1</a>');
  const out: string[] = []; let buf: string[] = []; let kind = '';
  const flush = () => {
    if (!buf.length) return;
    const li = buf.map(inline);
    out.push(kind === 'ul' ? `<ul style="margin:0 0 12px;padding-left:22px">${li.map((x) => `<li>${x}</li>`).join('')}</ul>`
      : kind === 'q' ? `<blockquote style="margin:0 0 12px;padding:2px 0 2px 12px;border-left:3px solid #c9ccd6">${li.join('<br>')}</blockquote>`
      : `<p style="margin:0 0 12px">${li.join('<br>')}</p>`);
    buf = [];
  };
  for (const line of body.split('\n')) {
    const k = line.startsWith('- ') ? 'ul' : line.startsWith('> ') ? 'q' : line.trim() ? 'p' : '';
    if (k !== kind) flush();
    kind = k;
    if (k) buf.push(k === 'p' ? line : line.slice(2));
  }
  flush();
  return out.join('');
}

function htmlEmail(body: string): string {
  const bodyHtml = bodyToHtml(body);
  return `
<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1d2e">
  <div style="padding:24px 0 16px"><img src="cid:${LOGO_CID}" alt="Sayakaya" width="180" style="display:block"></div>
  <div style="font-size:14px;line-height:1.6">${bodyHtml}</div>
  <hr style="margin:28px 0;border:none;border-top:1px solid #e7e4dc">
  <div style="font-size:11px;line-height:1.6;color:#6b7280">${FOOTER_HTML}</div>
</div>`;
}

interface Attachment { filename: string; content: Buffer | Uint8Array }
interface Message {
  from?: string; to: string; subject: string; text: string; html: string;
  attachments: { filename: string; content: Buffer | Uint8Array; cid?: string; contentDisposition?: string }[];
}

// Every email goes out through here, so each one lands in the Email recap
// log (sent or failed) without its caller having to remember to. Mirrors
// send() in server/mail.js.
async function send(message: Message, log: EmailLog.EmailLogMeta): Promise<void> {
  const id = crypto.randomUUID();
  const logged = { ...message, subject: log.subject || message.subject };
  try {
    const info = await (await getTransport()).sendMail({ ...message, headers: EmailLog.sesHeaders(id, log.category) });
    await EmailLog.record({ id, message: logged, log, status: 'sent', sesId: EmailLog.sesMessageId(info.response) });
  } catch (e) {
    await EmailLog.record({ id, message: logged, log, status: 'failed', error: (e as Error).message });
    throw e;
  }
}

// attachments: [{ filename, content: Buffer }, ...] — one or more PDFs.
// from: overrides the default sender (index.ts picks a different verified
// SES identity for Send statement vs. Send fund performance).
// log: what the Email recap shows for this send (see send() above).
export async function sendStatementEmail({ to, subject, body, name, attachments, from, log, plain }: {
  to: string; subject?: string; body?: string; name?: string; attachments: Attachment[]; from?: string; log?: EmailLog.EmailLogMeta; plain?: boolean;
}): Promise<void> {
  const who = name || 'Investor';
  const fill = (x: string) => x.replaceAll('{{name}}', who);
  const text = fill(body || defaultBody({ name }));
  await send({
    from: from || Deno.env.get('SMTP_FROM'),
    to,
    subject: fill(subject || defaultSubject()),
    text: stripMarkup(text),
    // plain: custom email, no logo/footer
    html: plain ? `<div style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#1a1d2e">${bodyToHtml(text)}</div>` : htmlEmail(text),
    attachments: plain ? attachments : [
      ...attachments,
      { filename: 'sayakaya-horizontal.png', content: LOGO_BUFFER, cid: LOGO_CID, contentDisposition: 'inline' },
    ],
  }, { category: 'statement', source: 'script', ...log });
}

// Dashboard-staff email (not investor-facing) — skips the APERD/regulatory
// footer used on statement emails, since that disclosure doesn't apply here.
export async function sendPasswordResetEmail({ to, username, resetUrl }: {
  to: string; username: string; resetUrl: string;
}): Promise<void> {
  const text = `Hi ${username},\n\nWe received a request to reset your Sayakaya Analytics password.\n\nReset your password: ${resetUrl}\n\nThis link expires in 30 minutes and can only be used once. If you didn't request this, you can safely ignore this email, your password won't change.`;
  const html = `
<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1d2e">
  <div style="padding:24px 0 16px"><img src="cid:${LOGO_CID}" alt="Sayakaya" width="180" style="display:block"></div>
  <div style="font-size:14px;line-height:1.6">
    <p>Hi ${escapeHtml(username)},</p>
    <p>We received a request to reset your Sayakaya Analytics password.</p>
    <p><a href="${resetUrl}" ses:no-track style="display:inline-block;background:#3a50ab;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Reset password</a></p>
    <p style="color:#6b7280;font-size:12px">This link expires in 30 minutes and can only be used once. If you didn't request this, you can safely ignore this email, your password won't change.</p>
  </div>
</div>`;
  await send({
    from: Deno.env.get('SMTP_FROM'),
    to,
    subject: 'Reset your Sayakaya Analytics password',
    text,
    html,
    attachments: [{ filename: 'sayakaya-horizontal.png', content: LOGO_BUFFER, cid: LOGO_CID, contentDisposition: 'inline' }],
  }, { category: 'password_reset', source: 'system', description: `Password reset link for dashboard account ${username}` });
}

// Sent when an admin creates a dashboard account (email + access tabs only,
// no password) — reuses the password-reset token/link mechanism, so this is
// just different copy pointing at the same activation URL.
export async function sendInviteEmail({ to, activateUrl, sentBy }: {
  to: string; activateUrl: string; sentBy?: string | null;
}): Promise<void> {
  const text = `You've been invited to Sayakaya Analytics.\n\nActivate your account and set a password: ${activateUrl}\n\nThis link expires in 3 days and can only be used once. If you weren't expecting this, you can safely ignore this email.`;
  const html = `
<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1d2e">
  <div style="padding:24px 0 16px"><img src="cid:${LOGO_CID}" alt="Sayakaya" width="180" style="display:block"></div>
  <div style="font-size:14px;line-height:1.6">
    <p>You've been invited to Sayakaya Analytics.</p>
    <p><a href="${activateUrl}" ses:no-track style="display:inline-block;background:#3a50ab;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">Activate account</a></p>
    <p style="color:#6b7280;font-size:12px">This link expires in 3 days and can only be used once. If you weren't expecting this, you can safely ignore this email.</p>
  </div>
</div>`;
  await send({
    from: Deno.env.get('SMTP_FROM'),
    to,
    subject: 'Activate your Sayakaya Analytics account',
    text,
    html,
    attachments: [{ filename: 'sayakaya-horizontal.png', content: LOGO_BUFFER, cid: LOGO_CID, contentDisposition: 'inline' }],
  }, { category: 'invite', source: 'system', description: 'Invitation to activate a dashboard account', sentBy });
}

// Confirms whoever is setting up an automated send actually controls the
// confirmation email address before the schedule is created — dashboard-staff
// email, so (like the password reset above) no APERD/regulatory footer.
const KIND_LABEL: Record<string, string> = { statement: 'Send e-statement & portfolio', fund_performance: 'Send fund performance' };
export async function sendScheduleOtpEmail({ to, code, kind, sentBy }: { to: string; code: string; kind: string; sentBy?: string | null }): Promise<void> {
  const label = KIND_LABEL[kind] || 'a scheduled send';
  const text = `A ${label} schedule is being set up on Sayakaya Analytics.\n\nConfirmation code: ${code}\n\nThis code expires in 10 minutes. If you didn't request this, you can ignore this email, no schedule will be created without it.`;
  const html = `
<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1a1d2e">
  <div style="padding:24px 0 16px"><img src="cid:${LOGO_CID}" alt="Sayakaya" width="180" style="display:block"></div>
  <div style="font-size:14px;line-height:1.6">
    <p>A <strong>${escapeHtml(label)}</strong> schedule is being set up on Sayakaya Analytics.</p>
    <p style="font-size:28px;font-weight:700;letter-spacing:4px;margin:20px 0">${escapeHtml(code)}</p>
    <p style="color:#6b7280;font-size:12px">This code expires in 10 minutes. If you didn't request this, you can ignore this email, no schedule will be created without it.</p>
  </div>
</div>`;
  await send({
    from: Deno.env.get('SMTP_FROM'),
    to,
    subject: `Confirm your ${label} schedule, ${code}`,
    text,
    html,
    attachments: [{ filename: 'sayakaya-horizontal.png', content: LOGO_BUFFER, cid: LOGO_CID, contentDisposition: 'inline' }],
  }, {
    category: 'schedule_otp', source: 'system', sentBy,
    description: `Confirmation code for a ${label} schedule`,
    subject: `Confirm your ${label} schedule (code not logged)`,
  });
}
