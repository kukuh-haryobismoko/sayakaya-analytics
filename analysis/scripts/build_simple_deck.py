"""Simple, non-technical funnel/lifecycle deck (HTML, clickable) + PDF + ID speaker notes.
Data: scratch/r120.txt..r123.txt (scripts/120_refresh.sql, 121_refresh2.sql, 122_refresh3.sql, 123_leak_events.sql, cutoff 2026-12-13).
Run: python3 build_simple_deck.py   (needs Chrome for the PDF)"""
import json, re, os, subprocess, collections
SC = os.path.expanduser('~/.hermes/cache/scratch/')
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'outputs') + '/'
def load(f): return {m.group(1): json.loads(m.group(2)) for m in re.finditer(r'## (\w+)\n(.*)', open(SC + f).read())}
S, S2, S3, S4 = load('r120.txt'), load('r121.txt'), load('r122.txt'), load('r123.txt')
F = S['funnel'][0]; KM = S['kyc_month']

# ---------- derived numbers ----------
pct = lambda a, b: 100 * a / b
per100 = [100, pct(F['submitted'], F['reg']), pct(F['approved'], F['reg']), pct(F['investors'], F['reg']), pct(F['repeat_inv'], F['reg']), pct(F['active'], F['reg'])]
dot_n = [100, round(per100[1]), round(per100[2]), round(per100[3]), round(per100[4]), max(1, round(per100[5]))]
lost1 = 100 - per100[1]; lost2 = pct(F['approved_never_bought'], F['approved']); lost3 = pct(F['churned'], F['investors'])
mat = S3['mature_inclhnwi'][0]; kr24 = pct(mat['rep'], mat['mature'])
ka = {x['platform']: x for x in S['kyc_app']}; kr23 = pct(sum(x['submitted'] for x in ka.values()), sum(x['started'] for x in ka.values()))
w = S['approve_week']
d1 = {x['it']: x['u'] for x in S4['leak1_screens']}; c1 = S4['leak1_screens'][0]['cohort']; d2 = {x['it']: x['u'] for x in S4['leak2_events']}; a2 = S4['leak2_any'][0]
b1 = d1['register_success']; k1 = d1['kyc_success']; lost_k = b1 - k1; sel_drop = d1['kyc_start'] - d1['SelfieCameraScreen']; nostart = b1 - d1['kyc_start']
c2 = a2['cohort']; reopen = a2['opened_after']; never_reopen = c2 - reopen; no_fund = reopen - d2['ProductListScreen']; co_drop = d2['SubscriptionFormBottomSheet'] - d2['PaymentScreen']; fm = d2['SubscriptionFormBottomSheet']
est = 'investors who first bought 4+ months ago'
gk22 = round(0.25 * 715); sub23 = sum(x['submitted'] for x in ka.values()); st23 = sum(x['started'] for x in ka.values()); gk23 = round(0.87 * st23); gk24 = round(0.683 * mat['mature'])
def wk(a, b):
    r = [x for x in w if a <= x['wk']['value'] < b]; n = sum(x['n'] for x in r); k = sum(x['bought7'] for x in r); return pct(k, n), k, n
fb = [wk('2026-07-20', '2026-10-05'), wk('2026-10-05', '2026-11-23'), wk('2026-11-23', '2026-11-30')]
act = [(x['b'], pct(x['churn'], x['n']), x['n']) for x in S2['act30_mature']]
bon = S2['bonus_status'][0]
nf = collections.defaultdict(lambda: {'hnwi': 0, 'other': 0})
for r in S['netflow_month']: nf[r['m']][r['seg']] += float(r['buy_bn']) - float(r['sell_bn'])
months = sorted(nf); full = [m for m in months if m < '2026-12']
avg_nf = sum(nf[m]['hnwi'] + nf[m]['other'] for m in full) / len(full)
pos_m = sum(1 for m in full if nf[m]['hnwi'] + nf[m]['other'] > 0)
hn_avg = sum(nf[m]['hnwi'] for m in full) / len(full); ot_avg = sum(nf[m]['other'] for m in full) / len(full)
LAST = '2026-12-13'
aum = {x['d']['value']: float(x['aum_bn']) for x in S3['aum_daily']}
big_sell = sum(float(x['sell_bn']) for x in S3['daily_flow'] if x['d']['value'] in ('2026-11-25', '2026-11-26', '2026-11-30'))
rej = collections.defaultdict(lambda: collections.defaultdict(int))
for r in S['reject_month']: rej[r['m']][r['cat']] += r['users']
rt = collections.Counter()
for m in rej:
    for c, n in rej[m].items(): rt[c] += n
rtot = sum(rt.values())
print('check', [round(x, 1) for x in per100], round(lost1, 1), round(lost2, 1), round(lost3, 1), round(kr24, 1), round(kr23, 1), [(round(a), b, c) for a, b, c in fb], round(avg_nf, 1), pos_m, round(big_sell, 1), aum['2026-11-23'], aum[LAST])

# ---------- svg / html helpers ----------
T, R, A, G = '#0d9488', '#c2410c', '#b7791f', '#cfcac0'
def f0(x): return f'{x:.0f}'
def months_lbl(m): return ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][int(m[5:]) - 1]

def kyc_table():
    rows = ''
    mx = max(x['reg'] for x in KM)
    for idx, x in enumerate(KM):
        s, a, b = pct(x['submitted'], x['reg']), pct(x['approved'], x['submitted']), pct(x['investors'], x['approved'])
        cell = lambda v, c: f'<td><span class="pc" style="background:rgba({c},{0.18 + v / 100 * 0.5:.2f})">{f0(v)}%</span></td>'
        part = ' <i>(1–13 Dec)</i>' if x['m'] == '2026-12' else ''
        hot = ' class="hot"' if x['m'] in ('2026-10', '2026-11') else ''
        rows += f'<tr{hot} style="--i:{idx}"><th>{months_lbl(x["m"])}{part}</th><td class="bar" style="--w:{x["reg"] / mx * 100:.1f}%"><b></b><span>{x["reg"]:,}</span></td>{cell(s, "13,148,136")}{cell(a, "13,148,136")}{cell(b, "194,65,12")}</tr>'
    return f'<table class="kyc"><thead><tr><th></th><th>New sign-ups<small>&nbsp;</small></th><th>Sent KYC<small>of sign-ups</small></th><th>Approved<small>of sent</small></th><th>Bought<small>of approved</small></th></tr></thead><tbody>{rows}</tbody></table>'

def rej_chart():
    cats = [('Bank account', '#1f2937'), ('ID card (KTP)', R), ('Selfie', A), ('Signature', T), ('Other', G)]
    W, H, base, sc = 1000, 470, 430, 2.4
    out = f'<svg viewBox="0 0 {W} {H}" class="chart">'
    for i, m in enumerate(sorted(rej)):
        x = 20 + i * 80; y = base
        d = dict(rej[m]); d['Other'] = d.get('Other', 0) + d.pop('Data mismatch', 0)
        for c, col in cats:
            h = d.get(c, 0) * sc
            if h: y -= h; out += f'<rect class="bx" style="--i:{i};--oy:{base}px" x="{x}" y="{y:.1f}" width="52" height="{h:.1f}" fill="{col}"><title>{months_lbl(m)} {c}: {d[c]}</title></rect>'
        tot = sum(d.values())
        out += f'<text x="{x + 26}" y="{y - 6:.1f}" text-anchor="middle" class="v">{tot}</text><text x="{x + 26}" y="{base + 22}" text-anchor="middle" class="ax">{months_lbl(m)}</text>'
    return out + '</svg>'

def legend(items): return '<div class="lg">' + ''.join(f'<span><i style="background:{c}"></i>{t}</span>' for t, c in items) + '</div>'

GOAL = 17  # KR 2.1: average monthly netflow above Rp17 bn (about Rp200 bn more AUM in 2027)
def nf_chart():
    seg = {m: (nf[m]['hnwi'], nf[m]['other']) for m in months}
    upm = max(sum(v for v in x if v > 0) for x in seg.values()); dnm = max(-sum(v for v in x if v < 0) for x in seg.values())
    W, sc, top = 1100, 2.0, 12; vmax = max(upm, GOAL) + 6
    Y = lambda v: top + (vmax - v) * sc
    base = Y(-dnm) + 8; H = int(base + 66)
    out = f'<svg viewBox="0 0 {W} {H}" class="chart">'
    out += f'<line x1="40" x2="880" y1="{Y(GOAL):.1f}" y2="{Y(GOAL):.1f}" stroke="#0f766e" stroke-dasharray="6 5" stroke-width="2.5"/><text x="892" y="{Y(GOAL) + 5:.1f}" fill="#0f766e" class="tg">goal &gt;+{GOAL} bn</text>'
    out += f'<line x1="40" x2="880" y1="{Y(0):.1f}" y2="{Y(0):.1f}" stroke="#1c2530" stroke-width="1.5"/><text x="892" y="{Y(0) + 6:.1f}" class="ax">0 = break-even</text>'
    for i, m in enumerate(months):
        x = 55 + i * 68; part = m == '2026-12'
        up = dn = 0
        for sg, col in (('hnwi', '#1f2937'), ('other', T)):
            v = nf[m][sg]
            if v >= 0: y0 = Y(up + v); up += v
            else: y0 = Y(0) + dn * sc; dn += -v
            out += f'<rect class="bx" style="--i:{i};--oy:{Y(0):.1f}px" x="{x}" y="{y0:.1f}" width="46" height="{max(abs(v) * sc, 0.5):.1f}" fill="{col}" opacity="{0.35 if part else 1}"><title>{months_lbl(m)} {sg}: {v:+.1f} bn</title></rect>'
        tot = nf[m]['hnwi'] + nf[m]['other']
        out += f'<text x="{x + 23}" y="{base + 26:.1f}" text-anchor="middle" class="ax">{months_lbl(m)}{"*" if part else ""}</text><text x="{x + 23}" y="{base + 58:.1f}" text-anchor="middle" class="v" style="fill:{"#0f766e" if tot >= 0 else R}">{tot:+.0f}</text>'
    return out + '</svg>'

def simple_bars(items, unit='%', maxv=100, w=620, color=T, hl=None):
    out = ''
    for i, (lab, v, sub) in enumerate(items):
        col = (hl or {}).get(i, color)
        out += f'<div class="hb"><div class="hl">{lab}<small>{sub}</small></div><div class="ht"><b style="width:{v / maxv * 100:.1f}%;background:{col}"></b></div><div class="hv" style="color:{col}">{f0(v)}{unit}</div></div>'
    return out

TREES, KRS = [], []
def tree(sym, causes):
    TREES.append((sym, causes))
    cs = ''
    for i, (title, tag, ev, fix) in enumerate(causes, 1):
        cls = {'Evidence': 'ev', 'To verify': 'tv', 'Not the cause': 'nc'}[tag]
        cs += f'<div class="cause c-{cls}" data-step="{i}"><span class="tag {cls}">{tag}</span><h4>{title}</h4><p>{ev}</p><em>{fix}</em></div>'
    return f'<div class="tree"><div class="sym"><small>What we see</small>{sym}</div><div class="arr">because</div><div class="causes">{cs}</div></div>'

def kr_card(code, title, now, goal, gap, deadline, leak, inits, step, ppl=''):
    KRS.append((code, title, now, goal, gap, deadline, leak, inits))
    ts = ''.join(f'<div><small>{l}</small><b>{v}</b></div>' for l, v in zip(('Now', 'Goal', 'Gap'), (now, goal, gap)))
    li = ''.join(f'<li>{i}</li>' for i in inits)
    return f'''<div class="kr" data-step="{step}"><div class="krh"><span>{code}</span><small>by {deadline} · plugs {leak}</small></div><h3>{title}</h3>
<div class="tgt">{ts}</div><p class="ppl">{ppl}</p><h5>Initiatives</h5><ul>{li}</ul></div>'''

# ---------- slides ----------
slides = []  # (html, notes_ID)
def S_(html, notes, cls=''): slides.append((cls, html, notes))
head = lambda kicker, title: f'<div class="kick">{kicker}</div><h2>{title}</h2>'
cut = 'Data to 13 Dec 2026'
stage = [5 if i < dot_n[5] else 4 if i < dot_n[4] else 3 if i < dot_n[3] else 2 if i < dot_n[2] else 1 if i < dot_n[1] else 0 for i in range(100)]
IC = {'user': '<svg viewBox="0 0 40 40"><circle cx="16" cy="13" r="6"/><path d="M4 34c0-7 5-11 12-11s12 4 12 11M31 9v10M26 14h10"/></svg>',
      'id': '<svg viewBox="0 0 40 40"><rect x="4" y="9" width="32" height="22" rx="3.5"/><circle cx="14" cy="18" r="3.5"/><path d="M8.5 27c.8-3 2.8-4.5 5.5-4.5s4.7 1.5 5.5 4.5M24 17h8M24 22l3 3 5-6"/></svg>',
      'buy': '<svg viewBox="0 0 40 40"><path d="M8 34V26M16 34V20M24 34V14M32 34V8M5 36h32"/></svg>',
      'loop': '<svg viewBox="0 0 40 40"><path d="M7 17a14 14 0 0 1 24-6l3 3M34 6v8h-8M33 23a14 14 0 0 1-24 6l-3-3M6 34v-8h8"/></svg>'}
DROP = '<svg class="dr" viewBox="0 0 24 32"><path d="M12 3C12 3 4 14 4 21a8 8 0 0 0 16 0C20 14 12 3 12 3z"/></svg>'
herodots = ''.join(f'<i class="dot" data-s="{v}" data-c="0"></i>' for v in stage)

S_(f'''<div class="hero"><div class="title"><div class="kick">Product &amp; Tech 2027 · Objective 2</div><h1>Where we lose people,<br>and how 2027<br><em>plugs the gaps</em></h1>
<p>Sayakaya sign-up to investor journey in three leaks</p><div class="foot0">{cut} · click or press → to move · N for speaker notes · F for full screen</div></div>
<div class="art"><div class="dots">{herodots}</div><p>Each dot is 1 of 100 sign-ups. The darker the dot, the further that person got.</p></div></div>''',
'''Pembukaan. Deck ini versi sederhana dari deck 30 slide (deck lama tetap dipakai kalau ada yang minta angka detail).
Janji ke audiens: 12 menit, 3 masalah, 4 target, tiap target punya inisiatif.
Tekan -> atau klik untuk maju. Beberapa slide muncul bertahap, jadi klik sambil bercerita. Tekan N untuk lihat catatan ini di layar, F untuk layar penuh.''', 'center')

dots = ''.join(f'<i class="dot" data-s="{5 if i < dot_n[5] else 4 if i < dot_n[4] else 3 if i < dot_n[3] else 2 if i < dot_n[2] else 1 if i < dot_n[1] else 0}"></i>' for i in range(100))
labels = [f'{dot_n[0]} sign up', f'{dot_n[1]} send their KYC', f'{dot_n[2]} get approved', f'{dot_n[3]} buy a fund', f'{dot_n[4]} buy again', f'{dot_n[5]} still active']
S_(f'''{head('The big picture', 'Out of every 100 people who sign up…')}<div class="split"><div class="dots" data-maxstep="5">{dots}</div>
<div class="steps">{''.join(f'<div class="stp" data-step="{i}"><i class="sw" style="background:var(--s{i})"></i><b>{dot_n[i]}</b><span>{labels[i][len(str(dot_n[i])) + 1:]}</span></div>' for i in range(1, 6))}
<p class="cap">Click to walk down the journey. "Still active" = bought within the last 90 days.</p></div></div>''',
f'''Pesan: dari {F['reg']:,} orang yang daftar, cuma sekitar {dot_n[3]} per 100 yang pernah beli, dan {dot_n[5]} per 100 yang masih aktif.
Klik pelan-pelan, satu langkah satu kalimat. Angka asli: daftar {F['reg']:,}, kirim KYC {F['submitted']:,}, approved {F['approved']:,}, investor {F['investors']:,}, beli ulang {F['repeat_inv']:,}, aktif <=90 hari {F['active']:,}.
Scope: tidak termasuk akun HNWI (121 SID) dan referral RAIZ. Ini juga dasar "per 100" — dibulatkan.
Kalau ditanya "kok kecil banget": investor ever dibanding semua pendaftar sejak awal, bukan conversion bulan ini.''')

S_(f'''{head('Focus', 'Three leaks. Everything else is detail.')}<div class="journey">
<div class="node">{IC['user']}Sign up</div><div class="leakb" data-step="1" data-goto="L1" tabindex="0" role="link">{DROP}<b>Leak 1</b><span>{f0(lost1)}% never send KYC</span></div>
<div class="node">{IC['id']}KYC approved</div><div class="leakb" data-step="2" data-goto="L2" tabindex="0" role="link">{DROP}<b>Leak 2</b><span>{f0(lost2)}% never buy</span></div>
<div class="node">{IC['buy']}First buy</div><div class="leakb" data-step="3" data-goto="L3" tabindex="0" role="link">{DROP}<b>Leak 3</b><span>{f0(lost3)}% go quiet</span></div><div class="node">{IC['loop']}Loyal investor</div></div>
<p class="cap2">Click a leak to jump to it. Each leak has: what we see → why it happens → which KR fixes it.</p>''',
f'''Ini slide peta. Alurnya linear: daftar -> KYC -> approved -> beli pertama -> bertahan.
Leak 1: {lost1:.0f}% pendaftar tidak pernah kirim KYC ({F['reg'] - F['submitted']:,} orang).
Leak 2: {lost2:.0f}% yang approved tidak pernah beli ({F['approved_never_bought']:,} orang).
Leak 3: {lost3:.0f}% investor diam >90 hari ({F['churned']:,} dari {F['investors']:,}).
Catatan: di deck 30 slide penomoran leak beda (Leak 1 = setelah approval). Di sini diurut sesuai perjalanan user supaya mudah dijelaskan.
Bisa klik kotak leak untuk loncat.''')

S_(f'''<span id="L1"></span>{head('Leak 1 · Sign-up → KYC', f'KYC by month: more people sign up, but who finishes?')}{kyc_table()}
<p class="cap2" data-step="1">Oct–Nov: sign-ups jumped 4–8×. More people sent KYC and almost all were approved, but far fewer went on to buy.</p>''',
'''Baca tabel dari kiri ke kanan: berapa daftar, berapa % kirim KYC, berapa % approved, berapa % lanjut beli.
Titik cerita: Okt-Nov pendaftar naik tajam (491 dan 998 vs 94-131 per bulan di Agu-Sep), kirim KYC naik ke ~72%, approved tetap ~88%. Tapi % yang beli turun dari 29-39% ke 12-16%.
Artinya KYC bukan masalah utama di bulan-bulan itu; masalahnya setelah approve (Leak 2).
Hati-hati: Des baru 1-13 Des, dan bulan terbaru belum "matang" (orang masih bisa beli nanti).
Basis: user per bulan daftar. Tidak termasuk HNWI dan RAIZ.''')

order = ['Bank account', 'ID card (KTP)', 'Selfie', 'Signature', 'Other']
share = lambda c: pct(rt[c] + (rt['Data mismatch'] if c == 'Other' else 0), rtot)
S_(f'''{head('Leak 1 · Sign-up → KYC', 'Why KYC notes say "rejected", by month')}<div class="split2 wide"><div>{rej_chart()}{legend([('Bank account', '#1f2937'), ('ID card (KTP)', R), ('Selfie', A), ('Signature', T), ('Other', G)])}</div>
<div class="side"><div class="big" data-step="1"><b>{f0(share('Bank account') + share('ID card (KTP)'))}%</b><span>of rejection notes are bank account or ID card</span></div>
<div class="big" data-step="2"><b>8×</b><span>more rejection notes in Nov than in Sep (165 vs 20), as sign-ups grew</span></div></div></div>''',
f'''Grafik = jumlah user yang ditolak per bulan, dipecah alasan (dari catatan reviewer / tabel user_remarks).
Total {rtot} user-catatan penolakan Jan-Des 2026 (hitung per bulan catatan, bukan per status rejected di tabel KYC; angkanya tidak harus sama). Bank account {rt['Bank account']}, KTP {rt['ID card (KTP)']}, selfie {rt['Selfie']}, tanda tangan {rt['Signature']}.
Awal tahun dominan rekening bank; Okt-Nov dominan KTP.
Inisiatif nyambung: validasi rekening bank dan cek foto/tanda tangan sebelum submit (KR 2.3).
Catatan: ini hitungan user per bulan keputusan, bukan semua remark (7.087 remark seluruh waktu, 4.891 = KTP+selfie+tanda tangan).''')

S_(f'''{head('Leak 1 · Sign-up → KYC', 'Where in the app people drop out of KYC')}<div class="split2 wide"><div class="hbs">{simple_bars([('Signed up in app', 100, f'{b1:,} users'), ('Started KYC (ID card)', pct(d1['kyc_start'], b1), f"{d1['kyc_start']:,} users"), ('Reached selfie', pct(d1['SelfieCameraScreen'], b1), f"{d1['SelfieCameraScreen']:,} users"), ('Filled personal data', pct(d1['ProfileVerificationScreen'], b1), f"{d1['ProfileVerificationScreen']:,} users"), ('Added bank account', pct(d1['BankVerificationScreen'], b1), f"{d1['BankVerificationScreen']:,} users"), ('Signed and sent KYC', pct(k1, b1), f'{k1:,} users')], hl={1: A, 2: R})}</div>
<div class="side"><div class="big" data-step="1"><b>{sel_drop}</b><span>users stop between the ID card photo and the selfie, the biggest single drop ({f0(pct(sel_drop, lost_k))}% of all KYC losses)</span></div>
<div class="big" data-step="2"><b>{nostart}</b><span>sign up but never start KYC</span></div></div></div>
''',
f'''Sumber: event GA4 (layar app) untuk {c1:,} pendaftar sejak 1 Okt-13 Des 2026; {b1:,} punya event register_success. Query 123_leak_events.sql (leak1_screens). Tanpa HNWI, RAIZ, karyawan.
Baca dari atas ke bawah: berapa % pendaftar yang sampai tiap langkah KYC. Langkah = layar: KTP (kyc_start), selfie, data diri, rekening bank, tanda tangan + kirim (kyc_success).
Drop terbesar: {sel_drop} user berhenti antara foto KTP dan selfie ({pct(sel_drop, lost_k):.0f}% dari {lost_k} user yang hilang). Lalu {nostart} user daftar tapi tidak mulai KYC. Setelah selfie, drop kecil (sekitar 90 user sampai rekening bank, 28 sampai tanda tangan).
Sejak Okt, {pct(k1, c1):.0f}% pendaftar kirim KYC; semua waktu cuma {pct(F['submitted'], F['reg']):.0f}%. Pendaftar lama banyak yang tidak pernah menyelesaikan; jangan campur dua angka ini.
Hati-hati: hitungan user per layar, bukan urutan ketat. Dec 1-13 ikut dan belum matang.''')

S_(f'''<span id="L1b"></span>{head('Leak 1 · Root cause', f'Why {f0(lost1)}% never send their KYC')}{tree(f'{f0(lost1)}% of <span style="white-space:nowrap">sign-ups</span><br>never send KYC', [
 ('People stall at the ID photo', 'Evidence', f'Since Oct, {f0(pct(k1, c1))}% of sign-ups send KYC. The biggest drop is ID card photo → selfie ({sel_drop} users). {nostart} never start.', 'Fix: improved KYC entry, lifecycle emails'),
 ('Photos and bank details bounce', 'Evidence', f'{f0(share("Bank account") + share("ID card (KTP)"))}% of rejection notes: bank account or ID card. Android finishes less ({f0(pct(ka["ANDROID"]["submitted"], ka["ANDROID"]["started"]))}% vs iOS {f0(pct(ka["IOS"]["submitted"], ka["IOS"]["started"]))}%).', 'Fix: photo and signature checks, bank validation'),
 ('Rejected users rarely return', 'Evidence', 'Only about 1 in 20 rejection notes is followed by a purchase.', 'Fix: clear re-submit guidance, KYC decision queue'),
 ('Waiting for review', 'Not the cause', 'Half of decisions come within 10 minutes. Weekend submits wait longer (slowest 10%: 16h vs 2h).', 'Fix: weekend review (small)')])}''',
f'''Pohon sebab: kiri = gejala, kanan = penyebab. Klik untuk memunculkan satu per satu.
Label: Evidence = ada datanya. To verify = dugaan, belum diuji. Not the cause = sudah kita cek dan bukan penyebab.
1) Orang yang buka KYC di app, {kr23:.0f}% selesai ({sub23:,} dari {st23:,}). Sejak Okt, drop terbesar ada di layar foto KTP ke selfie ({sel_drop} user), lalu {nostart} user tidak mulai KYC (lihat slide sebelumnya). Penyebab di layar itu belum diuji (kamera, kualitas foto, atau orang berhenti).
2) Penolakan: rekening bank dan KTP paling banyak. Android {pct(ka['ANDROID']['submitted'], ka['ANDROID']['started']):.0f}% vs iOS {pct(ka['IOS']['submitted'], ka['IOS']['started']):.0f}%.
3) 337 dari 7.087 catatan penolakan diikuti pembelian (4,8%).
4) Waktu tunggu bukan penyebab: median 8 menit, 58% selesai dalam 10 menit, 90% dalam ~14 jam.
Cara hitung jam: dari event GA4 kyc_success pertama user (submit KYC) sampai perubahan status pertama pending_verification -> verified/failed di user_status_logs. Jam kalender (malam dan weekend ikut dihitung, bukan jam kerja). Submit 1 Okt-13 Des 2026, n=1.295, akun besar dikeluarkan. 'Slowest 10%' = persentil 90 (APPROX_QUANTILES). Weekend = submit Sabtu/Minggu WIB: p90 16,4 jam (n=326) vs 4,6 jam hari kerja (n=956).
Rinci per jam submit: weekend siang p90 hanya 0,6 jam; yang lama submit malam (18-24: median 14,6 jam di weekend, n=115) dan dini hari. Jadi penyebabnya lebih tepat 'di luar jam kerja reviewer' daripada 'weekend'. Kelompok kecil (n=6 sampai 26) jangan dikutip.
Kalau ditanya "kenapa berhenti di foto KTP?": datanya baru menunjukkan DI MANA, belum KENAPA. Jujur: perlu eksperimen (kamera, panduan foto).''')

S_(f'''<span id="L2"></span>{head('Leak 2 · Approved → first buy', 'Approved, but not buying')}<div class="split2"><div>{simple_bars([('Jul–Sep', fb[0][0], f'{fb[0][1]} of {fb[0][2]}'), ('5 Oct–22 Nov', fb[1][0], f'{fb[1][1]} of {fb[1][2]}'), ('23–29 Nov', fb[2][0], f'{fb[2][1]} of {fb[2][2]}')], maxv=40, hl={1: R, 2: R})}
<p class="cap">Share of approved users who bought within 7 days of approval</p></div>
<div class="side"><div class="big" data-step="1"><b>{F['approved_never_bought']:,}</b><span>approved users have never bought</span></div>
<div class="big" data-step="2"><b>{bon['never_paid']:,}</b><span>of {bon['bonus_users_ok_status']:,} bonus recipients never paid with their own money</span></div></div></div>''',
f'''Pesan: setelah Okt, yang beli dalam 7 hari turun dari ~{fb[0][0]:.0f}% ke ~{fb[1][0]:.0f}% dan minggu terakhir {fb[2][0]:.1f}%.
Basis: user approved per minggu approve, beli = beli asli (bukan bonus) dalam 7 hari. Minggu 30 Nov belum lengkap jadi tidak dipakai.
KR 2.2 di deck lama baseline 10,6% (76/715, 1 Okt-23 Nov); hitungan mingguan ini ~10% (beda cara potong periode, bukan beda definisi).
{F['approved_never_bought']:,} = approved yang belum pernah beli asli. Bonus: {bon['never_paid']:,} dari {bon['bonus_users_ok_status']:,} penerima bonus tidak pernah bayar, nilai bonus Rp{int(bon['idr_never_paid']) / 1e6:.0f} juta.
Kalau ditanya angka bonus lama (3.675 / 6.180): itu cutoff 23 Nov, sekarang update.''')

S_(f'''{head('Leak 2 · Approved → first buy', 'Where in the app approved users drop out')}<div class="split2 wide"><div class="hbs">{simple_bars([('Approved since 1 Oct', 100, f'{c2:,} users'), ('Opened the app again', pct(reopen, c2), f'{reopen:,} users'), ('Saw the fund list', pct(d2['ProductListScreen'], c2), f"{d2['ProductListScreen']:,} users"), ('Started the buy form', pct(d2['SubscriptionFormBottomSheet'], c2), f"{d2['SubscriptionFormBottomSheet']:,} users"), ('Reached payment', pct(d2['PaymentScreen'], c2), f"{d2['PaymentScreen']:,} users"), ('Bought', pct(a2['bought'], c2), f"{a2['bought']:,} users")], hl={1: R, 2: A})}</div>
<div class="side" style="gap:10px"><div class="big" data-step="1" style="padding:10px 16px"><b>{never_reopen}</b><span>never open the app again after approval ({f0(pct(never_reopen, c2))}%)</span></div>
<div class="big" data-step="2" style="padding:10px 16px"><b>{no_fund}</b><span>open the app but never look at a fund list</span></div>
<div class="big" data-step="3" style="padding:10px 16px"><b>{co_drop}</b><span>start the buy form but never reach payment ({f0(pct(co_drop, fm))}%)</span></div></div></div>''',
f'''Sumber: event GA4 (layar app) untuk {c2:,} user yang berubah ke verified sejak 1 Okt-13 Des 2026 (user_status_logs); beli = transaksi asli setelah approve ({a2['bought']:,}). Query 123_leak_events.sql (leak2_events, leak2_any). Tanpa HNWI, RAIZ, karyawan.
Hanya event SETELAH waktu approve yang dihitung. Baca dari atas: berapa user yang membuka app lagi ({reopen:,}), lihat daftar fund ({d2['ProductListScreen']:,}), buka detail fund ({d2['ProductDetailScreen']:,}), buka form beli ({d2['SubscriptionFormBottomSheet']:,}), checkout ({d2['SubscriptionCheckoutScreen']:,}), layar bayar ({d2['PaymentScreen']:,}), beli ({a2['bought']:,}).
Leak terbesar bukan di layar bayar: {never_reopen} user ({pct(never_reopen, c2):.0f}%) tidak pernah membuka app lagi; {no_fund} lagi buka app tapi tidak melihat daftar fund. Dari form beli ke layar bayar hilang {co_drop} user ({pct(co_drop, fm):.0f}%).
Basis ini user sejak Okt (1.292), bukan 13.683 approved sepanjang waktu. Hitungan user per layar, bukan urutan ketat. Event GA4 tidak ada untuk user web.''')

S_(f'''<span id="L2b"></span>{head('Leak 2 · Root cause', f'Why {f0(lost2)}% of approved users never buy')}{tree(f'{f0(lost2)}% of approved<br>never buy', [
 ('New sign-ups are less ready to buy', 'Evidence', 'Sign-ups went 131 (Sep) → 491 (Oct) → 998 (Nov). Share who then buy fell from 39% to 16% and 12%.', 'Fix: first-investment message, Day 3/7/21 nudges'),
 ('Bonus credit does not become a real first buy', 'Evidence', f'{bon["never_paid"]:,} of {bon["bonus_users_ok_status"]:,} bonus recipients never paid with their own money.', 'Fix: bonus paid out after first real buy'),
 ('Paying takes effort', 'Evidence', f"{co_drop} of {fm} who start the buy form ({f0(pct(co_drop, fm))}%) never reach the payment screen. Smaller than the first two losses.", 'Fix: auto debit, virtual account, QRIS'),
 ('Nobody follows up after approval', 'Evidence', f'{never_reopen} of {c2:,} approved since Oct ({f0(pct(never_reopen, c2))}%) never open the app again. There is no first-buy prompt yet, only a push notification.', 'Fix: post-approval CRM trigger')])}''',
'''Penyebab kuat (Evidence): (1) gelombang pendaftar baru Okt-Nov kurang siap beli, mungkin dari kampanye/booth tertentu (belum dipecah per sumber, bisa jadi follow-up); (2) bonus tidak berubah jadi pembelian asli.
Evidence (3) pembayaran: dari yang buka form beli, {pct(co_drop, fm):.0f}% tidak sampai layar bayar (lihat slide sebelumnya); drop ini lebih kecil dari yang tidak membuka app lagi (38%). Fakta dari tim (4): first-buy prompt BELUM ada; setelah approve hanya push notification, tidak ada follow-up untuk user yang diam. Dampaknya ke pembelian belum diuji. Angka 61 dari 333 di deck lama dibuang karena menganggap prompt sudah ada. Inisiatif CRM trigger menjawab 38% yang tidak membuka app lagi; auto debit, VA, QRIS menjawab drop di checkout.
Kalau ada marketing tanya "campaign mana yang buruk": belum dipecah per kanal di deck ini; bisa dipecah dari sales_code/referrer (permintaan lanjutan).
Menunggu approval BUKAN penyebab (median 8 menit).''')

S_(f'''<span id="L3"></span>{head('Leak 3 · Investor → stays', 'The first month decides who stays')}<div class="split2"><div>{simple_bars([(('No active day' if a == '0' else f'{a} active day' + ('' if a == '1' else 's')), v, f'{n:,} investors') for a, v, n in act], hl={0: R, 1: R, 2: A, 3: T})}
<p class="cap">Share who go silent for 90+ days, by active days in their first 30 days (established investors: first buy 4+ months ago; big accounts excluded)</p></div>
<div class="side"><div class="big" data-step="1"><b>{f0(kr24)}%</b><span>of established investors have bought on 2 or more different days</span></div>
<div class="big" data-step="2"><b>Rp{big_sell:.0f} bn</b><span>sold in 3 days (25, 26, 30 Nov). AUM {aum['2026-11-23']:.1f}&nbsp;→&nbsp;{aum[LAST]:.1f} bn by 13 Dec</span></div></div></div>''',
f'''Pesan: investor yang aktif di bulan pertama jauh lebih jarang hilang. 0 hari aktif: {act[0][1]:.0f}% diam; 4+ hari: {act[3][1]:.0f}%.
Basis: investor yang beli pertama >=120 hari lalu (4 bulan+) (n={sum(a[2] for a in act):,}); "aktif" = hari ada transaksi di 30 hari sesudah beli pertama; "diam" = tidak ada transaksi >90 hari.
{kr24:.1f}% = investor yang beli pertama 4+ bulan lalu dan sudah beli di >=2 hari berbeda ({mat['rep']:,} dari {mat['mature']:,}); ini baseline KR 2.4 (termasuk HNWI).
AUM (semua user, semua fund ACTIVE/UPDATE, fund USD dikali kurs; sama dengan kartu Platform AUM dashboard) {aum['2026-11-23']:.1f} M (23 Nov) ke {aum[LAST]:.1f} M (13 Des), selisih Rp{aum['2026-11-23'] - aum[LAST]:.1f} M karena pembelian baru (termasuk fund USD) menutup penjualan. Tiga hari penarikan (25, 26, 30 Nov) total jual Rp{big_sell:.1f} M. Sudah dicek per akun (read-only, 6 Des): Rp59,2 M (99,5%) dari 7 akun HNWI (daftar 121 SID); 4 transaksi jual >= Rp1 M = Rp57,4 M. Turun juga bisa karena NAV.''')

S_(f'''<span id="L3b"></span>{head('Leak 3 · Root cause', f'Why {f0(lost3)}% of investors go quiet')}{tree(f'{f0(lost3)}% of investors<br>silent for 90+ days', [
 ('No habit in month one', 'Evidence', f'{act[0][1]:.0f}% go silent if they did nothing after the first buy; {act[3][1]:.0f}% with 4+ active days.', 'Fix: Day 3/7/21 nudges'),
 ('Many buy only once', 'Evidence', f'Only {f0(kr24)}% of investors who started 4+ months ago bought on 2+ days. 4 in 10 stop at one.', 'Fix: repeat-buy reminders, auto debit'),
 ('A few big accounts move the money', 'Evidence', 'About 90 big accounts hold 77% of AUM and made about 89% of money out (Sep–Nov). Three days in late Nov: Rp' + f'{big_sell:.0f} bn sold.', 'Fix: RM watch-list for big accounts'),
 ('No reminder after the first buy', 'To verify', 'Our guess: nothing nudges them after the first buy. Not yet tested.', 'Fix: lifecycle emails')])}''',
'''(1) kebiasaan bulan pertama; (2) banyak yang beli sekali saja; (3) uang keluar didominasi segelintir akun besar (HNWI): ~92 akun pegang 77% AUM dan ~89% uang keluar (Sep-22 Nov); (4) belum ada pengingat setelah beli pertama (dugaan).
Poin 3 penting untuk tim non-teknis: "churn" dalam rupiah bukan masalah 1000 user kecil, tapi beberapa akun besar. Itu sebabnya ada inisiatif RM watch-list.
Penarikan 25, 26, 30 Nov sudah dicek per akun (lihat slide 11): bilang "segelintir akun besar", jangan "semua HNWI". Alasan mereka jual belum diketahui.''')

bars = nf_chart()
gap = GOAL - avg_nf
S_(f'''{head('Objective 2 · KR 2.1', 'What we want, and how we measure it')}<div class="def"><b>Objective</b><div>Make it effortless to start and keep investing, for new and existing customers <small>(Raker 2027, Objective 2)</small></div>
<b>Goal</b><div>About <b>Rp200 bn more AUM</b> by Dec 2027. The Raker plan counts Rp206 bn from new clients (RM Rp181 bn, B2B2C Rp24 bn).</div>
<b>Key result</b><div><b>KR 2.1:</b> average monthly netflow above <b>Rp{GOAL} bn</b> by end of year ({GOAL} × 12 ≈ {GOAL * 12} bn)</div>
<b>Metric</b><div>Netflow = completed buys minus completed sells, all users, per month</div>
<b>Baseline</b><div><b>{avg_nf:+.0f} bn</b> a month, Jan–Nov 2026. Only {pos_m} of 11 months positive</div>
<b class="gp" data-step="1">Gap</b><div class="gp" data-step="1"><b>+{gap:.0f} bn a month</b> to close. Big accounts set the sign ({hn_avg:+.0f} bn a month)</div></div>''',
f'''Slide ini kerangka KR 2.1 (revisi): Objective -> Goal -> KR -> Metric -> Baseline -> Gap.
Objective = Objective 2 di deck Raker 2027. Goal = tambahan AUM sekitar Rp200 M sampai Des 2027; di Raker, 'Channel initiatives' menargetkan AUM Des-27 Rp206,4 M (RM Rp181,3 M, B2B2C Rp23,9 M, sisanya SBN dan digital ads).
KR 2.1 = rata-rata netflow bulanan di atas Rp{GOAL} M sampai akhir tahun (Des 2027). {GOAL} x 12 = {GOAL * 12} M, cocok dengan goal Rp200 M. Angka 700 M dan tier 25/30/40 yang lama sudah dibuang.
Baseline = {avg_nf:.1f} M per bulan (Jan-Nov 2026, tanggal created_at). Gap = {gap:.1f} M per bulan. Klik sekali untuk memunculkan gap.
Catatan jujur: Rp206 M di Raker adalah AUM dari klien baru. Netflow > Rp17 M per bulan hanya tercapai kalau dana nasabah lama tidak terus keluar, jadi penahanan akun besar adalah syarat, bukan tambahan.''')

S_(f'''<span id="KR"></span>{head('Money view · KR 2.1', 'Net flow: money in minus money out, by month')}<div class="split2 wide"><div>{bars}{legend([('Big accounts', '#1f2937'), ('Everyone else (small)', T)])}<p class="cap">Money in minus money out per month (Rp bn). Dashed line = KR 2.1 goal. Faded bar: 1–13 Dec only. AUM earns the fee, so money that stays longer is worth more than transaction count.</p></div>
<div class="side"><div class="big" data-step="1"><b>{avg_nf:+.0f} bn</b><span>average per month, Jan–Nov 2026. Only {pos_m} of 11 months positive</span></div>
<div class="big" data-step="2"><b>&gt;+{GOAL} bn</b><span>per month by end of 2027 ≈ Rp200&nbsp;bn more AUM. Gap: +{gap:.0f} bn a month</span></div></div></div>''',
f'''Ini baseline KR 2.1. Netflow = pembelian (buy) minus penjualan (sell) yang completed, semua user termasuk akun besar; bonus kecil (di bawah Rp0,2 M per bulan) ikut; hanya status completed.
Rata-rata Jan-Nov 2026 = Rp{avg_nf:.1f} M per bulan; hanya {pos_m} dari 11 bulan positif. Akun besar rata-rata {hn_avg:+.1f} M/bulan, sisanya {ot_avg:+.1f} M/bulan. Arah netflow ditentukan akun besar.
Goal baru: rata-rata di atas Rp{GOAL} M per bulan (sekitar Rp200 M tambahan AUM sampai akhir 2027). Dari {avg_nf:.0f} ke +{GOAL} butuh selisih {gap:.0f} M per bulan, jadi bukan cuma 'kurangi keluar' tapi juga tambah uang masuk dari klien baru (RM, B2B2C).
Kalau goal baru tercapai hanya di akhir tahun, rata-rata setahun akan lebih rendah. Sebutkan 'rata-rata Jan-Des 2027' dan minta tim konfirmasi.
Kerangka: tujuan utama Product & Tech = user menahan AUM selama mungkin, karena makin lama AUM tinggal makin besar fee. KR 2.4 (beli di >=2 hari) hanya proxy kebiasaan.
Hari ini: AUM Rp{aum[LAST]:.1f} M (13 Des). Netflow 1-13 Des +{nf['2026-12']['hnwi'] + nf['2026-12']['other']:.0f} M (sebagian besar 1 hari).
Catatan definisi: dashboard (aumHistory di server/queries.js) menaruh transaksi di completed_at + 1 hari; deck ini pakai created_at. Netflow fund USD dikonversi dengan kurs harian. Versi dashboard sebelumnya: rata-rata Jan-Nov = -23 M/bulan dan 3 dari 11 bulan positif (belum dihitung ulang dengan kurs; deck: {avg_nf:.0f} M, {pos_m} dari 11). Samakan definisi sebelum baseline dibekukan.''')

kr1 = kr_card('KR 2.1', 'Average monthly netflow above Rp17&nbsp;bn', f'{avg_nf:+.0f} bn', '&gt;+17 bn', f'+{gap:.0f} bn', 'Dec 2027', 'Leak 3', ['RM watch-list for big accounts <em>(new)</em>', 'Auto debit: Mandiri and BNI (Q1), BCA (Q2)', 'New money: 8 RMs and B2B2C partners (Raker)'], 1, '<b>Money target, not a user count.</b> About 90 big accounts hold 77% of AUM.')
kr2 = kr_card('KR 2.2', '25% of approved users buy within 7 days', '10.6%', '25%', '+14.4 pp', 'Dec 2027', 'Leak 2', ['Post-approval CRM trigger + first-investment message', 'Bonus paid only after a real first buy <em>(new)</em>', 'Virtual accounts + QRIS via new payment gateway'], 2, f'<b>76</b> of 715 approved users bought in 7 days → <b>{gk22}</b> of 715 (<b>+{gk22 - 76}</b> people)')
S_(f'''{head('Objective 2 · Targets and initiatives', 'KR 2.1 and 2.2: keep the money, win the first buy')}<div class="two">{kr1}{kr2}</div>''',
f'''Target sekarang satu angka per KR, sama dengan deck Raker (tier Floor/Target/Stretch dibuang karena Raker tidak punya tier).
KR 2.1: baseline {avg_nf:.0f} M/bulan, goal > +{GOAL} M/bulan, gap {gap:.0f} M. Inisiatif: RM watch-list (usulan baru dari analisis ini), auto debit (Raker: BNI dan Mandiri Q1, BCA Q2), uang baru dari 8 RM dan B2B2C (Raker: Rp181 M dan Rp24 M AUM Des-27).
KR 2.2: Raker bilang 25% dari 10,6% sampai akhir tahun. Hitungan mingguan kita ~{fb[1][0]:.0f}% (beda cara potong periode). Inisiatif: CRM trigger pasca-approval dan pesan first-investment (Raker), bonus cair setelah beli asli (usulan baru), VA + QRIS lewat payment gateway baru (Raker, kuartal tidak saya pastikan).
Label '(new)' = usulan dari analisis ini, belum ada di Raker.''')

kr3 = kr_card('KR 2.3', '87% of KYC starters send their KYC', f'{kr23:.1f}%', '87%', f'+{87 - kr23:.1f} pp', 'Jun 2027', 'Leak 1', ['Improved KYC experience (Raker)', 'Bank account validation + photo checks <em>(new)</em>', 'KYC decision queue with due dates (Raker)'], 1, f'<b>{sub23:,}</b> of {st23:,} KYC starters sent it → <b>{gk23:,}</b> of {st23:,} (<b>+{gk23 - sub23}</b> people)')
kr4 = kr_card('KR 2.4', 'Repeat-buy rate up 6 pp (bought on 2+ days)', f'{kr24:.1f}%', '68.3%', f'+{68.3 - kr24:.1f} pp', 'Dec 2027', 'Leak 3', ['Repeat-buy reminders for one-time buyers', 'Auto debit for monthly top-ups', 'Lifecycle emails: onboarding, approved, reactivation'], 2, f'<b>{mat["rep"]:,}</b> of {mat["mature"]:,} established investors bought on 2+ days → <b>{gk24:,}</b> of {mat["mature"]:,} (<b>+{gk24 - mat["rep"]}</b> people)')
S_(f'''{head('Objective 2 · Targets and initiatives', 'KR 2.3 and 2.4: finish KYC, keep investing')}<div class="two">{kr3}{kr4}</div>''',
f'''KR 2.3: Raker = 87% dari 82,6% sampai akhir H1 2027. Baseline kita {kr23:.1f}% = orang yang mulai KYC di app lalu kirim ({sum(x['submitted'] for x in ka.values()):,} dari {sum(x['started'] for x in ka.values()):,}); beda sumber dengan 82,6%, pilih satu dan konsisten.
KR 2.4: Raker = naik 6 poin dari 62,3% ke 68,3% sampai akhir tahun. Baseline kita {kr24:.1f}% = {mat['rep']:,}/{mat['mature']:,} (investor yang beli pertama 4+ bulan lalu, sudah beli >=2 hari berbeda; termasuk HNWI). Ini bukan ukuran 'beli ulang 30 hari' (38,8%), jangan dicampur.
Angka orang di tiap kartu = target persen dikali basis yang sama: KR 2.2 basis 715 approved (Raker 76/715); KR 2.3 basis {st23:,} yang mulai KYC; KR 2.4 basis {mat['mature']:,} investor yang beli pertama 4+ bulan lalu. Basis nyata akan berubah; jumlah orang hanya ilustrasi ukuran gap. KR 2.1 satuan rupiah, bukan user.
Auto debit muncul di KR 2.1 dan 2.4 karena menjawab dua masalah. '(new)' = usulan analisis ini, belum ada di Raker.''')

S_(f'''{head('Recommendations', 'Three moves, each with an owner and a date')}<div class="map">
<div class="row" data-step="1"><div class="lk" style="border-color:{R}">1 · Hold big accounts<small>RM watch-list, ~90 big accounts</small></div><div class="ar">→</div><div class="kk">KR 2.1<small>Big-account netflow ≥ 0</small></div><div class="ar">→</div><div class="ii">Head of Sales · Jan 2027<small>Pass if big-account netflow stops being negative</small></div></div>
<div class="row" data-step="2"><div class="lk" style="border-color:{R}">2 · Make repeat buying automatic<small>Auto debit + lifecycle emails</small></div><div class="ar">→</div><div class="kk">KR 2.1 + 2.4<small>Repeat rate {f0(kr24)}% → 68%</small></div><div class="ar">→</div><div class="ii">Product &amp; Tech · Q1–Q2 2027<small>Pass if repeat rate hits 68.3%</small></div></div>
<div class="row" data-step="3"><div class="lk" style="border-color:{R}">3 · Turn approvals into first buys<small>CRM trigger + bonus after first buy</small></div><div class="ar">→</div><div class="kk">KR 2.2<small>First buy ≤7 days 10.6% → 25%</small></div><div class="ar">→</div><div class="ii">Product &amp; Tech + Marketing · 2027<small>Pass if first-buy rate hits 25%</small></div></div></div>
<div class="ask" data-step="4"><b>To decide</b> One baseline definition for KR 2.1 (−28 or −23 bn) · Average of 2027 or December only · Confirm owners</div>''',
'''Penutup. Tiga rekomendasi, masing-masing satu KR, satu owner, satu tanggal. Sengaja tidak lebih dari tiga.
1) RM watch-list: ~90 akun besar pegang 77% AUM dan ~89% uang keluar. Owner Head of Sales (di Raker dia pemilik RM scorecard); tim analytics menyuplai daftar dan alert. Mulai bersamaan RM pilot Januari. Pass kalau netflow akun besar tidak lagi negatif tiap bulan.
2) Auto debit (Raker: Mandiri dan BNI Q1, BCA Q2) + lifecycle email. Owner Product & Tech. Ukuran: repeat rate dari 62,3% ke 68,3% dan share user dengan auto debit.
3) CRM trigger pasca-approval + bonus cair setelah beli asli. Owner Product & Tech bersama Marketing; di Raker Marketing punya alur push 45/60/90 hari untuk user idle.
Tiga keputusan yang diminta: (1) baseline KR 2.1 pakai -28 (created_at) atau -23 (dashboard); (2) rata-rata setahun 2027 atau hanya Desember; (3) konfirmasi owner. Owner Product & Tech adalah usulan, Raker tidak menyebut owner untuk inisiatif produk.
Kalau waktu mepet, cukup slide 2, 3, dan ini.''')

if __name__ == '__main__':
    # ---------- html ----------
    CSS = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'simple_deck.css')).read()
    JS = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'simple_deck.js')).read()
    N = len(slides)
    def deco(i, h):  # leak tracker (wayfinding) + footer brand
        m = re.search(r'class="kick">Leak (\d)', h)
        trk = '<div class="trk">' + ''.join(f'<i{" class=on" if j == int(m.group(1)) else ""}>Leak {j}</i>' for j in (1, 2, 3)) + '</div>' if m else ''
        return trk + ('' if i == 0 else '<div class="brand">Sayakaya · Product &amp; Tech 2027</div>')
    body = ''.join(f'<section class="slide {c}"><div class="in">{h}</div>{deco(i, h)}<div class="num">{i + 1} / {N}</div><aside class="notes">{n}</aside></section>' for i, (c, h, n) in enumerate(slides))
    html = f'<!doctype html><html lang="en"><meta charset="utf-8"><title>Sayakaya: three leaks (simple deck)</title><meta name="viewport" content="width=device-width"><style>{CSS}</style><body><div id="stage"><div id="bar"></div>{body}</div><div id="np"></div><script>{JS}</script></body></html>'
    open(OUT + 'funnel_lifecycle_simple.html', 'w').write(html)
    md = '# Speaker notes (ID) — simple three-leaks deck\n\nData sampai 13 Des 2026. Tekan N di HTML untuk catatan tiap slide.\n\n' + ''.join(f'## Slide {i + 1}\n{re.sub(chr(10), chr(10) + chr(10), n)}\n\n' for i, (c, h, n) in enumerate(slides))
    open(OUT + 'slide_notes_simple_ID.md', 'w').write(md)
    chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    subprocess.run([chrome, '--headless=new', '--disable-gpu', '--no-pdf-header-footer', f'--print-to-pdf={OUT}funnel_lifecycle_simple.pdf', 'file://' + os.path.abspath(OUT + 'funnel_lifecycle_simple.html') + '?print=1'], check=True, capture_output=True)
    pg = int(re.search(r'Pages:\s+(\d+)', subprocess.run(['pdfinfo', OUT + 'funnel_lifecycle_simple.pdf'], capture_output=True, text=True).stdout).group(1))
    assert pg == len(slides), f'PDF has {pg} pages, expected {len(slides)} (a slide overflowed)'
    print('slides', len(slides))
