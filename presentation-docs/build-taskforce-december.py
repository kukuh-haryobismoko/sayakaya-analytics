#!/usr/bin/env python3
"""AI Taskforce update, December 2026 (animated HTML deck). Output: ai-taskforce-december-2026.html
CSS + logo are taken from the November deck so the family looks the same. Numbers: see
ai-taskforce-december-2026-speaker-notes.md for sources and estimate bases."""
import re, pathlib
D = pathlib.Path(__file__).parent
nov = (D / 'ai-taskforce-business-support-2026-11.html').read_text()
css = re.search(r'<style>(.*?)</style>', nov, re.S).group(1)
logo = re.search(r'class="logo-mark" src="([^"]+)"', nov).group(1)
css += """
.slide{padding:44px 72px}
.bars{display:grid;gap:14px;margin-top:26px}
.bar-row{display:grid;grid-template-columns:200px 1fr 150px;gap:16px;align-items:center;font-size:15px}
.bar-row .lab{font-weight:700;line-height:1.25}.bar-row .lab small{display:block;font-weight:400;color:var(--muted);font-size:12.5px}
.bar-track{height:34px;background:#f1f2f7;border-radius:8px;overflow:hidden}
.bar-fill{height:100%;width:var(--w);background:var(--indigo);border-radius:8px}.bar-fill.g{background:var(--teal)}.bar-fill.r{background:var(--rose)}.bar-fill.d{background:#aab3de}
.bar-row .val{font-weight:800;font-size:16px}.bar-row .val small{display:block;font-weight:500;color:var(--muted);font-size:12.5px}
.wk{display:flex;gap:26px;align-items:flex-end;height:230px;margin-top:20px;border-bottom:2px solid var(--line)}
.wk>div{flex:1;display:flex;flex-direction:column;justify-content:flex-end;align-items:center;height:100%;font-weight:800;font-size:17px}
.wk .col-b{width:100%;background:var(--indigo);border-radius:8px 8px 0 0;height:var(--h);margin-top:6px}.wk .col-b.p{background:#aab3de}
.wk-lab{display:flex;gap:26px;font-size:12.5px;color:var(--muted);margin-top:6px}.wk-lab>div{flex:1;text-align:center;line-height:1.3}
.tl{display:grid;grid-template-columns:repeat(4,1fr);gap:0;margin-top:34px;position:relative}
.tl::before{content:"";position:absolute;left:0;right:0;top:13px;height:3px;background:var(--line)}
.tl>div{position:relative;padding:34px 18px 0 0}.tl>div::before{content:"";position:absolute;left:0;top:5px;width:19px;height:19px;border-radius:50%;background:var(--indigo);border:4px solid #fff;box-shadow:0 0 0 2px var(--indigo)}
.tl>div.now::before{background:var(--teal);box-shadow:0 0 0 2px var(--teal)}
.tl .m{font-family:ui-monospace,Menlo,monospace;font-size:12.5px;letter-spacing:1.5px;text-transform:uppercase;font-weight:700;color:var(--indigo)}.tl .now .m{color:#0a8f61}
.tl h3{font-size:21px;margin:6px 0 8px;letter-spacing:-.4px;line-height:1.2}.tl ul{margin:0;padding-left:17px;font-size:14px;line-height:1.5;color:var(--muted)}
.big4{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:22px}
.callout{background:var(--indigo-tint);border-left:4px solid var(--indigo);border-radius:10px;padding:16px 20px;font-size:16px;line-height:1.5;margin-top:22px}
.cover h1{font-size:60px}
.card{padding:26px 28px}.card-title{font-size:25px!important}.card-body{font-size:19px!important;line-height:1.5!important}
.mini{padding:20px 24px;margin-bottom:16px}.mini .h{font-size:21px!important}.mini .b{font-size:17.5px!important;line-height:1.5!important}
.tl ul{font-size:16.5px}.tl h3{font-size:24px}.callout{font-size:19px;padding:22px 26px;margin-top:34px}
.flow-box{font-size:18px!important;padding:24px 22px!important}.step .txt{font-size:19px!important}
.cmp td{font-size:18px!important;padding:20px 22px!important}.bar-row{font-size:18px;grid-template-columns:240px 1fr 170px}.bar-track{height:44px}.bars{gap:20px}
.wk{height:260px}.wk>div{justify-content:flex-end}
.slide.on .bar-fill{animation:dk-grow 1s .45s cubic-bezier(.2,.7,.2,1) both}
.slide.on .col-b{animation:dk-rise 1s .45s cubic-bezier(.2,.7,.2,1) both}
.slide.on .tl::before{animation:dk-line 1.1s .2s ease-out both;transform-origin:left}
.slide.on .flow-arrow{animation:dk-pulse 1.6s 1s ease-in-out infinite}
@keyframes dk-grow{from{width:0}}@keyframes dk-rise{from{height:0}}@keyframes dk-line{from{transform:scaleX(0)}}@keyframes dk-pulse{50%{transform:translateX(5px);color:var(--indigo)}}
@media (prefers-reduced-motion:reduce){.slide.on .bar-fill,.slide.on .col-b,.slide.on .tl::before,.slide.on .flow-arrow{animation:none!important}}
.slide .kicker{font-size:20px}.src{font-size:13px!important;color:#6b7186!important;bottom:22px!important}.page-num{font-size:14px!important;color:#8a90a6!important}
.cover{padding:0!important}.hero .n{font-size:84px;white-space:nowrap;letter-spacing:-4px}.flow{align-items:stretch!important}.flow-box{display:flex;align-items:center;justify-content:center}.hero .l{font-size:23px}.hero .s{font-size:16.5px}.tag{font-size:12px;padding:2px 10px}
.tl ul{font-size:19px;line-height:1.45}.tl h3{font-size:24px;min-height:60px}.callout{font-size:22px}
.callout.warn{background:#fff6e0;border-left-color:#e0a100}
.stat2{display:flex;gap:28px;margin-top:22px}.stat2>div{flex:1;border-top:4px solid var(--teal);padding-top:10px}.stat2>div.r{border-color:var(--rose)}
.stat2 .n{font-size:64px;font-weight:800;letter-spacing:-2px;line-height:1;color:#0a8f61}.stat2 .r .n{color:var(--rose)}.stat2 .l{font-size:19px;font-weight:700;margin-top:6px}
.bars{margin-top:20px;gap:14px!important}.bar-track{height:36px!important}.bar-row .lab small{font-size:14px}
.step{font-size:20px}
.big5{font-size:110px;font-weight:800;letter-spacing:-4px;line-height:1;color:#0a8f61}
.wk{height:280px}.wk>div{font-size:24px}.wk-lab{font-size:15px}
.card .tolink{display:inline-block;margin-top:10px;font-size:14px;font-weight:700;color:var(--indigo);font-family:ui-monospace,Menlo,monospace;letter-spacing:.5px}
.flow-box{font-size:21px!important;width:250px!important}.flow-arrow{font-size:34px!important}
@media screen{
.slide.on .bar-row:nth-child(3) .bar-fill{animation-delay:.65s}.slide.on .bar-row:nth-child(4) .bar-fill{animation-delay:.85s}.slide.on .bar-row:nth-child(5) .bar-fill{animation-delay:1.05s}
.slide.on .wk>div:nth-child(2) .col-b{animation-delay:.65s}.slide.on .wk>div:nth-child(3) .col-b{animation-delay:.85s}.slide.on .wk>div:nth-child(4) .col-b{animation-delay:1.05s}
.slide.on .tl>div::before{animation:dk-dot .5s cubic-bezier(.3,1.6,.5,1) both}.slide.on .tl>div:nth-child(2)::before{animation-delay:.5s}.slide.on .tl>div:nth-child(3)::before{animation-delay:.8s}.slide.on .tl>div:nth-child(4)::before{animation-delay:1.1s}
.slide.cover.on h1{animation:dk-in .9s .25s cubic-bezier(.2,.7,.2,1) both}}
@keyframes dk-dot{from{transform:scale(0)}}
@media (prefers-reduced-motion:reduce){.slide.on *{animation:none!important}}
"""
n = [0]
def slide(eyebrow, title, kicker, body, src='', cls=''):
    n[0] += 1
    return (f'<div class="slide {cls}"><div class="eyebrow eyebrow-dash">{eyebrow}</div><h1 class="title">{title}</h1>'
            + (f'<p class="kicker">{kicker}</p>' if kicker else '') + body
            + (f'<div class="src">{src}</div>' if src else '') + f'<div class="page-num">{n[0]+1:02d}</div></div>')
M = '<span class="tag m">Measured</span>'; E = '<span class="tag e">Estimate</span>'
def mini(h, b, c=''): return f'<div class="mini {c}"><div class="h">{h}</div><div class="b">{b}</div></div>'
def hero(num, lab, sub, tag, g=''): return f'<div><div class="n {g}">{num}</div><div class="l">{lab}</div><div class="s">{sub}</div><div class="s">{tag}</div></div>'

S = []
S.append(f'<div class="slide cover"><div class="cover-top"><img class="logo-mark" src="{logo}" alt="Sayakaya"></div><div class="cover-mid"><div class="eyebrow-dash">AI Taskforce &middot; Update</div><h1>What AI has done at Sayakaya, and what is new</h1><p class="sub">A recap of the work so far, how AI helps the team day to day, and what changed since the November update.</p></div><div class="cover-bottom"><span>SAYAKAYA</span><span>AI Taskforce &middot; December 2026</span></div></div>')

S.append(slide('RECAP', 'Five months ago one dashboard; today a working data platform',
 'The short version of what the AI assistant and one product owner have built together.',
 '<div class="tl">'
 '<div><div class="m">July</div><h3>First dashboard</h3><ul><li>10 working tabs on live data</li><li>Ask: plain-English questions</li></ul></div>'
 '<div><div class="m">September</div><h3>A platform for the team</h3><ul><li>28 tabs, personal logins</li><li>Role-based access, scheduled emails</li></ul></div>'
 '<div><div class="m">November</div><h3>Insight and control</h3><ul><li>Weekly digest, booth and funnel views</li><li>Cloud data bill down ~70% (est.)</li></ul></div>'
 '<div class="now"><div class="m">December</div><h3>Trust and visibility</h3><ul><li>Same-day cost alerts</li><li>Numbers agree on every screen</li><li>Decks build themselves daily</li></ul></div></div>'
 '<div class="callout"><b>One owner, one AI assistant.</b> Everything above was built by the product owner working with an AI assistant.</div>',
 'Sources: July, September and November AI Taskforce decks; project change history.'))

S.append(slide('HOW AI HELPS', 'AI does four jobs for the team: build, answer, watch, check',
 'Each one replaces work that used to wait for a person with spare time.',
 '<div class="card-grid" style="margin-top:26px">'
 '<div class="card accent-indigo"><div class="card-title">Builds</div><p class="card-body">The assistant writes and ships the platform alongside the owner: 224 changes in the ten weeks to mid-November.</p></div>'
 '<div class="card accent-teal"><div class="card-title">Answers</div><p class="card-body">Ask turns a plain-English question into a query and a chart. Colleagues no longer file a request and wait.</p></div>'
 '<div class="card accent-amber"><div class="card-title">Watches</div><p class="card-body">A written weekly digest, an unusual-day scan and, new this month, a Slack alert on every cloud data query.</p></div>'
 '<div class="card accent-rose"><div class="card-title">Checks</div><p class="card-body">AI review found a revenue figure that counted inactive funds on two screens. Fixed the same day (slide 8).</p></div></div>'
 '<div class="callout warn" style="margin-top:22px;font-size:19px;padding:14px 22px">Hours saved: <b>not measured</b>, so none is claimed here.</div>',
 'Sources: November deck (224 changes); project change history; AI working sessions, 7 December.'))

S.append(slide('RESULTS SO FAR', 'Four results from November still frame the project',
 'Figures from the 19 November update (data to mid-November).',
 '<div class="hero">' + hero('224', 'changes shipped to the platform in 10 weeks', 'New screens, fixes and cost savings.', M)
 + hero('1.9&times;', 'weekly dashboard use, last two weeks vs. the eight before', '46 a week on average, then 77 and 93.', M)
 + hero('&minus;70%', 'monthly cloud data bill after one round of fixes', 'A calculation from usage logs, not an invoice.', E, 'g')
 + hero('8 of 11', 'colleagues with a login did real work', 'Of 11 colleagues with a login.', M) + '</div>'
 '<div class="callout">The rest of this deck covers what happened <b>after</b> 16 November.</div>',
 'Source: AI Taskforce update, 19 November 2026. Updated figures follow on the next slides.'))

S.append(slide('NEW SINCE 16 NOVEMBER', 'Three weeks of steady work: more trust, more visibility, no new headline feature',
 '16 November to 9 December 2026.',
 '<div class="hero">' + hero('22', 'product changes shipped', 'Counted from the change history; deck and roster edits excluded.', M)
 + hero('9', 'colleagues used the dashboard', 'Owner, test and admin accounts excluded.', M)
 + hero('13', 'questions asked in Ask, by 4 people', 'November deck: 6 questions by 1 person.', M, 'g')
 + hero('5 of 5', 'daily management-deck builds succeeded', 'Latest five runs, 5 to 9 December.', M) + '</div>'
 '<div class="callout" style="margin-top:44px"><b>Honest read:</b> no new AI feature this period. The work went into cost visibility, correct numbers and safer emails.</div>',
 'Sources: project change history (29 commits, 7 not product work); dashboard activity log; GitHub Actions runs.'))

S.append(slide('NEW: COST VISIBILITY', 'Cloud costs now show up the same day, not at month end',
 'An AI-built Slack alert, live since 24 November.',
 '<div class="flow" style="margin-top:34px;justify-content:space-between"><div class="flow-box">A data query runs in the dashboard or a scheduled job</div><div class="flow-arrow">&rarr;</div><div class="flow-box">A check every 5 minutes picks it up</div><div class="flow-arrow">&rarr;</div><div class="flow-box good">Slack post: size, cost, and which dashboard user caused it</div></div>'
 '<div class="row" style="margin-top:34px;gap:22px"><div class="col">' + mini('Every query is labelled', 'Cost can be traced to a person or team, not only a total.', 'g')
 + '</div><div class="col">' + mini('Feature use only', 'The dashboard channel posts real actions, not page loads, so it stays readable.', '')
 + '</div><div class="col">' + mini('Why it matters', 'Cost used to show up only after the month closed. Now it shows the same day.', 'a') + '</div></div>',
 f'{M} Built 24 November, trimmed 26 November. Source: project change history.'))

S.append(slide('NEW: COST', 'Cost is still 58% below its peak, but it crept up 21% in the last month',
 'Estimated BigQuery bill for each rolling 30-day window.',
 '<div class="stat2"><div><div class="n">&minus;58%</div><div class="l">vs. the peak window</div></div><div class="r"><div class="n">+21%</div><div class="l">vs. the 30 days before</div></div></div>'
 '<div class="bars">'
 '<div class="bar-row"><div class="lab">11 Aug &ndash; 10 Sep<small>7,684 GiB read</small></div><div class="bar-track"><div class="bar-fill d" style="--w:79%"></div></div><div class="val">Rp 0.88M</div></div>'
 '<div class="bar-row"><div class="lab">10 Sep &ndash; 10 Oct<small>peak: 9,453 GiB read</small></div><div class="bar-track"><div class="bar-fill d" style="--w:100%"></div></div><div class="val">Rp 1.11M</div></div>'
 '<div class="bar-row"><div class="lab">10 Oct &ndash; 9 Nov<small>3,924 GiB read</small></div><div class="bar-track"><div class="bar-fill d" style="--w:34%"></div></div><div class="val">Rp 0.38M</div></div>'
 '<div class="bar-row"><div class="lab">9 Nov &ndash; 9 Dec<small>4,528 GiB read</small></div><div class="bar-track"><div class="bar-fill r" style="--w:41%"></div></div><div class="val">Rp 0.46M</div></div></div>'
 '<div class="row" style="margin-top:26px;gap:26px"><div class="col">' + mini('What happened', 'Data read rose 15% as use grew. The further ~23% saving planned in November has not happened yet.', 'a')
 + '</div><div class="col">' + mini('Cause not yet confirmed', 'First places to look: reads of users and campaigns data.', 'r') + '</div></div>',
 f'{E} Basis: BigQuery job log, billed bytes minus 1 TiB free, US$7.50/TiB, Rp 18,050/US$; storage excluded; not an invoice; rolling 30-day windows.'))

S.append(slide('NEW: ACCURACY', 'AI review found a number that was wrong on two screens at once',
 'Both screens agreed with each other, so nobody would have noticed.',
 '<table class="cmp" style="margin-top:24px"><tr><th class="before">What was wrong</th><th class="now">What it is now</th></tr>'
 '<tr><td class="before-cell">Revenue trend and the PWC revenue view also counted inactive funds (found 7 Dec)</td><td class="now-cell">Only active and updating funds are counted; both screens match</td></tr>'
 '<tr><td class="before-cell">MIS AUM used a different USD conversion from the Portfolio tab (4 Dec)</td><td class="now-cell">One conversion everywhere</td></tr>'
 '<tr><td class="before-cell">Portfolio USD rate was not tied to a clear date (8 Dec)</td><td class="now-cell">Uses the rate from the day before the portfolio date, with an automatic test</td></tr></table>'
 '<div class="callout"><b>Why it matters:</b> when every screen shows the same number, fewer questions land on the owner and management can trust what is on the page.</div>',
 f'{M} Source: project change history and AI working session of 7 December. No figures shown on purpose.'))

S.append(slide('NEW: CLIENT EMAIL', 'Staff can email clients from the dashboard, with guardrails',
 'Three changes since mid-November.',
 '<div class="card-grid" style="margin-top:26px;grid-template-columns:1fr 1fr 1fr">'
 '<div class="card accent-indigo"><div class="card-title">Send statement</div><p class="card-body">A ready Indonesian template (portfolio, e-statement or both) and a confirm step before a single send. Fewer wrong sends.</p></div>'
 '<div class="card accent-teal"><div class="card-title">Custom email</div><p class="card-body">A new admin section for one-off emails, sent from the company domain and recorded in the activity log. Used twice so far.</p></div>'
 '<div class="card accent-amber"><div class="card-title">Portfolio PDF</div><p class="card-body">Redesigned as landscape, two pages: holdings first, then NAV. Reports read the same every time.</p></div></div>'
 '<div class="callout warn" style="margin-top:40px"><b>Watch-out:</b> these emails reach real clients. Single sends ask for confirmation; custom email is sent straight away, with no approval step yet.</div>',
 f'{M} Source: project change history; activity log (6 statement emails, 2 custom emails since 16 Nov).'))

S.append(slide('NEW: ALWAYS CURRENT', 'The management decks now build themselves every morning',
 'No manual work before a meeting.',
 '<div class="row" style="margin-top:26px;gap:40px"><div class="col" style="flex:1.1">'
 '<div class="step a"><div class="lbl">05:30 WIB</div><div class="txt">A scheduled job reads the latest data and builds the Monthly Review deck</div></div>'
 '<div class="step b"><div class="lbl">Then</div><div class="txt">The deck is published into the Monthly Review tab</div></div>'
 '<div class="step c"><div class="lbl">Backup</div><div class="txt">A second job on the owner&rsquo;s Mac covers a failed run</div></div></div>'
 '<div class="col">' + '<div class="big5">5 of 5</div><div style="font-size:24px;font-weight:700;margin:10px 0 6px">recent runs succeeded</div><div style="font-size:17px;color:var(--muted);margin-bottom:22px">About 1 minute 40 seconds each, 5 to 9 December.</div>'
 + mini('Also new', 'A User Acquisition deck, and every deck now opens as an animated slide show.', 'a') + '</div></div>',
 f'{M} Source: GitHub Actions run history; project change history.'))

S.append(slide('USAGE', 'Use is flat at 36 to 80 actions a week, and one person drives 77% of it',
 'Real dashboard actions, 16 November to 9 December. Logins and admin work excluded.',
 '<div class="row" style="margin-top:6px;gap:44px"><div class="col" style="flex:1.2"><div style="font-weight:800;font-size:15px;margin-top:10px">Actions per week</div>'
 '<div class="wk"><div>36<span class="col-b" style="--h:90px"></span></div><div>80<span class="col-b" style="--h:200px"></span></div><div>60<span class="col-b" style="--h:150px"></span></div><div>65<span class="col-b p" style="--h:162px"></span></div></div>'
 '<div class="wk-lab"><div>from 16 Nov<br>5 users</div><div>from 23 Nov<br>6 users</div><div>from 30 Nov<br>5 users</div><div>from 7 Dec (3 days)<br>6 users</div></div></div>'
 '<div class="col">' + '<div class="big5" style="color:var(--rose)">77%</div><div style="font-size:22px;font-weight:700;margin:8px 0 16px">of all actions come from one user</div>'
 + mini('241 actions by 9 colleagues', '113 portfolio-fix views, 106 exports, 13 Ask questions.', '')
 + mini('Flat, not growing', 'The two November weeks, counted the same way, were 77 and 93.', 'a') + '</div></div>',
 f'{M} Source: dashboard activity log. Digest, anomaly scan and Monthly Review views are not logged, so they are not counted.'))

S.append(slide('WATCH-OUTS', 'Four things we are watching',
 'Where the picture is less comfortable.',
 '<div class="card-grid" style="margin-top:24px">'
 '<div class="card accent-rose"><div class="card-title">Cost drifted up</div><p class="card-body">+21% in 30 days. The planned further saving is not delivered yet.</p><span class="tolink">&rarr; NEXT STEP 1</span></div>'
 '<div class="card accent-amber"><div class="card-title">No billing access</div><p class="card-body">The owner cannot see the real invoice, so every cost figure is an estimate until a Billing Admin role or export is set up.</p><span class="tolink">&rarr; NEXT STEP 2</span></div>'
 '<div class="card accent-amber"><div class="card-title">Use is concentrated</div><p class="card-body">One person drives 77% of actions; some AI features are not measured at all.</p><span class="tolink">&rarr; NEXT STEP 3</span></div>'
 '<div class="card accent-indigo"><div class="card-title">Releases are still manual</div><p class="card-body">Automatic release is off until the Google Cloud setup is finished. The backup deck job runs on a single laptop.</p><span class="tolink">&rarr; NEXT STEP 4</span></div></div>',
 f'{M} Sources: BigQuery job log (estimate); project notes; workflow settings.'))

S.append(slide('NEXT', 'Four next steps, in the order we would take them',
 'Small, practical steps. Tell us which one matters most to you.',
 '<div class="card-grid" style="margin-top:26px">'
 '<div class="card accent-indigo"><div class="card-title">1. Bring the cloud data bill back down</div><p class="card-body">Start with users and campaigns data, then saved daily summaries.</p></div>'
 '<div class="card accent-indigo"><div class="card-title">2. Get billing visibility</div><p class="card-body">Ask a Billing Admin for read access or an export, so the bill is real, not estimated.</p></div>'
 '<div class="card accent-indigo"><div class="card-title">3. Widen who uses it</div><p class="card-body">Log digest and anomaly-scan use, and show more teams what Ask can do.</p></div>'
 '<div class="card accent-indigo"><div class="card-title">4. Finish automatic release</div><p class="card-body">Complete the Google Cloud setup so releases do not depend on one computer.</p></div></div>'
 '<div class="callout" style="margin-top:28px"><b>Your input:</b> which of these four should come first?</div>',
 'Next steps are the taskforce&rsquo;s working list, not commitments of budget or date.'))

html = ('<!doctype html><html><head><meta charset="utf-8"><title>AI Taskforce update, December 2026</title><style>' + css + '</style></head><body>\n'
        + '\n'.join(S) + '\n</body></html>')
out = D / 'ai-taskforce-december-2026.html'
out.write_text(html)
print(out, len(html), 'slides', len(S))
