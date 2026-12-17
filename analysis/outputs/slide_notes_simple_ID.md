# Speaker notes (ID) — simple three-leaks deck

Data sampai 13 Des 2026. Tekan N di HTML untuk catatan tiap slide.

## Slide 1
Pembukaan. Deck ini versi sederhana dari deck 30 slide (deck lama tetap dipakai kalau ada yang minta angka detail).

Janji ke audiens: 12 menit, 3 masalah, 4 target, tiap target punya inisiatif.

Tekan -> atau klik untuk maju. Beberapa slide muncul bertahap, jadi klik sambil bercerita. Tekan N untuk lihat catatan ini di layar, F untuk layar penuh.

## Slide 2
Pesan: dari 64,805 orang yang daftar, cuma sekitar 5 per 100 yang pernah beli, dan 1 per 100 yang masih aktif.

Klik pelan-pelan, satu langkah satu kalimat. Angka asli: daftar 64,805, kirim KYC 23,457, approved 17,231, investor 3,563, beli ulang 2,091, aktif <=90 hari 605.

Scope: tidak termasuk akun HNWI (121 SID) dan referral RAIZ. Ini juga dasar "per 100" — dibulatkan.

Kalau ditanya "kok kecil banget": investor ever dibanding semua pendaftar sejak awal, bukan conversion bulan ini.

## Slide 3
Ini slide peta. Alurnya linear: daftar -> KYC -> approved -> beli pertama -> bertahan.

Leak 1: 64% pendaftar tidak pernah kirim KYC (41,348 orang).

Leak 2: 79% yang approved tidak pernah beli (13,689 orang).

Leak 3: 83% investor diam >90 hari (2,958 dari 3,563).

Catatan: di deck 30 slide penomoran leak beda (Leak 1 = setelah approval). Di sini diurut sesuai perjalanan user supaya mudah dijelaskan.

Bisa klik kotak leak untuk loncat.

## Slide 4
Baca tabel dari kiri ke kanan: berapa daftar, berapa % kirim KYC, berapa % approved, berapa % lanjut beli.

Titik cerita: Okt-Nov pendaftar naik tajam (491 dan 998 vs 94-131 per bulan di Agu-Sep), kirim KYC naik ke ~72%, approved tetap ~88%. Tapi % yang beli turun dari 29-39% ke 12-16%.

Artinya KYC bukan masalah utama di bulan-bulan itu; masalahnya setelah approve (Leak 2).

Hati-hati: Des baru 1-13 Des, dan bulan terbaru belum "matang" (orang masih bisa beli nanti).

Basis: user per bulan daftar. Tidak termasuk HNWI dan RAIZ.

## Slide 5
Grafik = jumlah user yang ditolak per bulan, dipecah alasan (dari catatan reviewer / tabel user_remarks).

Total 630 user-catatan penolakan Jan-Des 2026 (hitung per bulan catatan, bukan per status rejected di tabel KYC; angkanya tidak harus sama). Bank account 234, KTP 228, selfie 98, tanda tangan 43.

Awal tahun dominan rekening bank; Okt-Nov dominan KTP.

Inisiatif nyambung: validasi rekening bank dan cek foto/tanda tangan sebelum submit (KR 2.3).

Catatan: ini hitungan user per bulan keputusan, bukan semua remark (7.087 remark seluruh waktu, 4.891 = KTP+selfie+tanda tangan).

## Slide 6
Sumber: event GA4 (layar app) untuk 2,001 pendaftar sejak 1 Okt-13 Des 2026; 1,866 punya event register_success. Query 123_leak_events.sql (leak1_screens). Tanpa HNWI, RAIZ, karyawan.

Baca dari atas ke bawah: berapa % pendaftar yang sampai tiap langkah KYC. Langkah = layar: KTP (kyc_start), selfie, data diri, rekening bank, tanda tangan + kirim (kyc_success).

Drop terbesar: 231 user berhenti antara foto KTP dan selfie (46% dari 499 user yang hilang). Lalu 150 user daftar tapi tidak mulai KYC. Setelah selfie, drop kecil (sekitar 90 user sampai rekening bank, 28 sampai tanda tangan).

Sejak Okt, 68% pendaftar kirim KYC; semua waktu cuma 36%. Pendaftar lama banyak yang tidak pernah menyelesaikan; jangan campur dua angka ini.

Hati-hati: hitungan user per layar, bukan urutan ketat. Dec 1-13 ikut dan belum matang.

## Slide 7
Pohon sebab: kiri = gejala, kanan = penyebab. Klik untuk memunculkan satu per satu.

Label: Evidence = ada datanya. To verify = dugaan, belum diuji. Not the cause = sudah kita cek dan bukan penyebab.

1) Orang yang buka KYC di app, 79% selesai (1,378 dari 1,740). Sejak Okt, drop terbesar ada di layar foto KTP ke selfie (231 user), lalu 150 user tidak mulai KYC (lihat slide sebelumnya). Penyebab di layar itu belum diuji (kamera, kualitas foto, atau orang berhenti).

2) Penolakan: rekening bank dan KTP paling banyak. Android 78% vs iOS 82%.

3) 337 dari 7.087 catatan penolakan diikuti pembelian (4,8%).

4) Waktu tunggu bukan penyebab: median 8 menit, 58% selesai dalam 10 menit, 90% dalam ~14 jam.

Cara hitung jam: dari event GA4 kyc_success pertama user (submit KYC) sampai perubahan status pertama pending_verification -> verified/failed di user_status_logs. Jam kalender (malam dan weekend ikut dihitung, bukan jam kerja). Submit 1 Okt-13 Des 2026, n=1.295, akun besar dikeluarkan. 'Slowest 10%' = persentil 90 (APPROX_QUANTILES). Weekend = submit Sabtu/Minggu WIB: p90 16,4 jam (n=326) vs 4,6 jam hari kerja (n=956).

Rinci per jam submit: weekend siang p90 hanya 0,6 jam; yang lama submit malam (18-24: median 14,6 jam di weekend, n=115) dan dini hari. Jadi penyebabnya lebih tepat 'di luar jam kerja reviewer' daripada 'weekend'. Kelompok kecil (n=6 sampai 26) jangan dikutip.

Kalau ditanya "kenapa berhenti di foto KTP?": datanya baru menunjukkan DI MANA, belum KENAPA. Jujur: perlu eksperimen (kamera, panduan foto).

## Slide 8
Pesan: setelah Okt, yang beli dalam 7 hari turun dari ~30% ke ~12% dan minggu terakhir 7.5%.

Basis: user approved per minggu approve, beli = beli asli (bukan bonus) dalam 7 hari. Minggu 30 Nov belum lengkap jadi tidak dipakai.

KR 2.2 di deck lama baseline 10,6% (76/715, 1 Okt-23 Nov); hitungan mingguan ini ~10% (beda cara potong periode, bukan beda definisi).

13,689 = approved yang belum pernah beli asli. Bonus: 3,495 dari 5,952 penerima bonus tidak pernah bayar, nilai bonus Rp272 juta.

Kalau ditanya angka bonus lama (3.675 / 6.180): itu cutoff 23 Nov, sekarang update.

## Slide 9
Sumber: event GA4 (layar app) untuk 1,292 user yang berubah ke verified sejak 1 Okt-13 Des 2026 (user_status_logs); beli = transaksi asli setelah approve (145). Query 123_leak_events.sql (leak2_events, leak2_any). Tanpa HNWI, RAIZ, karyawan.

Hanya event SETELAH waktu approve yang dihitung. Baca dari atas: berapa user yang membuka app lagi (804), lihat daftar fund (449), buka detail fund (348), buka form beli (245), checkout (217), layar bayar (154), beli (145).

Leak terbesar bukan di layar bayar: 488 user (38%) tidak pernah membuka app lagi; 355 lagi buka app tapi tidak melihat daftar fund. Dari form beli ke layar bayar hilang 91 user (37%).

Basis ini user sejak Okt (1.292), bukan 13.683 approved sepanjang waktu. Hitungan user per layar, bukan urutan ketat. Event GA4 tidak ada untuk user web.

## Slide 10
Penyebab kuat (Evidence): (1) gelombang pendaftar baru Okt-Nov kurang siap beli, mungkin dari kampanye/booth tertentu (belum dipecah per sumber, bisa jadi follow-up); (2) bonus tidak berubah jadi pembelian asli.

Evidence (3) pembayaran: dari yang buka form beli, {pct(co_drop, fm):.0f}% tidak sampai layar bayar (lihat slide sebelumnya); drop ini lebih kecil dari yang tidak membuka app lagi (38%). Fakta dari tim (4): first-buy prompt BELUM ada; setelah approve hanya push notification, tidak ada follow-up untuk user yang diam. Dampaknya ke pembelian belum diuji. Angka 61 dari 333 di deck lama dibuang karena menganggap prompt sudah ada. Inisiatif CRM trigger menjawab 38% yang tidak membuka app lagi; auto debit, VA, QRIS menjawab drop di checkout.

Kalau ada marketing tanya "campaign mana yang buruk": belum dipecah per kanal di deck ini; bisa dipecah dari sales_code/referrer (permintaan lanjutan).

Menunggu approval BUKAN penyebab (median 8 menit).

## Slide 11
Pesan: investor yang aktif di bulan pertama jauh lebih jarang hilang. 0 hari aktif: 91% diam; 4+ hari: 74%.

Basis: investor yang beli pertama >=120 hari lalu (4 bulan+) (n=3,376); "aktif" = hari ada transaksi di 30 hari sesudah beli pertama; "diam" = tidak ada transaksi >90 hari.

61.8% = investor yang beli pertama 4+ bulan lalu dan sudah beli di >=2 hari berbeda (2,161 dari 3,494); ini baseline KR 2.4 (termasuk HNWI).

AUM (semua user, semua fund ACTIVE/UPDATE, fund USD dikali kurs; sama dengan kartu Platform AUM dashboard) 246.7 M (23 Nov) ke 242.2 M (13 Des), selisih Rp4.5 M karena pembelian baru (termasuk fund USD) menutup penjualan. Tiga hari penarikan (25, 26, 30 Nov) total jual Rp59.5 M. Sudah dicek per akun (read-only, 6 Des): Rp59,2 M (99,5%) dari 7 akun HNWI (daftar 121 SID); 4 transaksi jual >= Rp1 M = Rp57,4 M. Turun juga bisa karena NAV.

## Slide 12
(1) kebiasaan bulan pertama; (2) banyak yang beli sekali saja; (3) uang keluar didominasi segelintir akun besar (HNWI): ~92 akun pegang 77% AUM dan ~89% uang keluar (Sep-22 Nov); (4) belum ada pengingat setelah beli pertama (dugaan).

Poin 3 penting untuk tim non-teknis: "churn" dalam rupiah bukan masalah 1000 user kecil, tapi beberapa akun besar. Itu sebabnya ada inisiatif RM watch-list.

Penarikan 25, 26, 30 Nov sudah dicek per akun (lihat slide 11): bilang "segelintir akun besar", jangan "semua HNWI". Alasan mereka jual belum diketahui.

## Slide 13
Slide ini kerangka KR 2.1 (revisi): Objective -> Goal -> KR -> Metric -> Baseline -> Gap.

Objective = Objective 2 di deck Raker 2027. Goal = tambahan AUM sekitar Rp200 M sampai Des 2027; di Raker, 'Channel initiatives' menargetkan AUM Des-27 Rp206,4 M (RM Rp181,3 M, B2B2C Rp23,9 M, sisanya SBN dan digital ads).

KR 2.1 = rata-rata netflow bulanan di atas Rp17 M sampai akhir tahun (Des 2027). 17 x 12 = 204 M, cocok dengan goal Rp200 M. Angka 700 M dan tier 25/30/40 yang lama sudah dibuang.

Baseline = -27.8 M per bulan (Jan-Nov 2026, tanggal created_at). Gap = 44.8 M per bulan. Klik sekali untuk memunculkan gap.

Catatan jujur: Rp206 M di Raker adalah AUM dari klien baru. Netflow > Rp17 M per bulan hanya tercapai kalau dana nasabah lama tidak terus keluar, jadi penahanan akun besar adalah syarat, bukan tambahan.

## Slide 14
Ini baseline KR 2.1. Netflow = pembelian (buy) minus penjualan (sell) yang completed, semua user termasuk akun besar; bonus kecil (di bawah Rp0,2 M per bulan) ikut; hanya status completed.

Rata-rata Jan-Nov 2026 = Rp-27.8 M per bulan; hanya 5 dari 11 bulan positif. Akun besar rata-rata -30.7 M/bulan, sisanya +3.0 M/bulan. Arah netflow ditentukan akun besar.

Goal baru: rata-rata di atas Rp17 M per bulan (sekitar Rp200 M tambahan AUM sampai akhir 2027). Dari -28 ke +17 butuh selisih 45 M per bulan, jadi bukan cuma 'kurangi keluar' tapi juga tambah uang masuk dari klien baru (RM, B2B2C).

Kalau goal baru tercapai hanya di akhir tahun, rata-rata setahun akan lebih rendah. Sebutkan 'rata-rata Jan-Des 2027' dan minta tim konfirmasi.

Kerangka: tujuan utama Product & Tech = user menahan AUM selama mungkin, karena makin lama AUM tinggal makin besar fee. KR 2.4 (beli di >=2 hari) hanya proxy kebiasaan.

Hari ini: AUM Rp242.2 M (13 Des). Netflow 1-13 Des +24 M (sebagian besar 1 hari).

Catatan definisi: dashboard (aumHistory di server/queries.js) menaruh transaksi di completed_at + 1 hari; deck ini pakai created_at. Netflow fund USD dikonversi dengan kurs harian. Versi dashboard sebelumnya: rata-rata Jan-Nov = -23 M/bulan dan 3 dari 11 bulan positif (belum dihitung ulang dengan kurs; deck: -28 M, 5 dari 11). Samakan definisi sebelum baseline dibekukan.

## Slide 15
Target sekarang satu angka per KR, sama dengan deck Raker (tier Floor/Target/Stretch dibuang karena Raker tidak punya tier).

KR 2.1: baseline -28 M/bulan, goal > +17 M/bulan, gap 45 M. Inisiatif: RM watch-list (usulan baru dari analisis ini), auto debit (Raker: BNI dan Mandiri Q1, BCA Q2), uang baru dari 8 RM dan B2B2C (Raker: Rp181 M dan Rp24 M AUM Des-27).

KR 2.2: Raker bilang 25% dari 10,6% sampai akhir tahun. Hitungan mingguan kita ~12% (beda cara potong periode). Inisiatif: CRM trigger pasca-approval dan pesan first-investment (Raker), bonus cair setelah beli asli (usulan baru), VA + QRIS lewat payment gateway baru (Raker, kuartal tidak saya pastikan).

Label '(new)' = usulan dari analisis ini, belum ada di Raker.

## Slide 16
KR 2.3: Raker = 87% dari 82,6% sampai akhir H1 2027. Baseline kita 79.2% = orang yang mulai KYC di app lalu kirim (1,378 dari 1,740); beda sumber dengan 82,6%, pilih satu dan konsisten.

KR 2.4: Raker = naik 6 poin dari 62,3% ke 68,3% sampai akhir tahun. Baseline kita 61.8% = 2,161/3,494 (investor yang beli pertama 4+ bulan lalu, sudah beli >=2 hari berbeda; termasuk HNWI). Ini bukan ukuran 'beli ulang 30 hari' (38,8%), jangan dicampur.

Angka orang di tiap kartu = target persen dikali basis yang sama: KR 2.2 basis 715 approved (Raker 76/715); KR 2.3 basis 1,740 yang mulai KYC; KR 2.4 basis 3,494 investor yang beli pertama 4+ bulan lalu. Basis nyata akan berubah; jumlah orang hanya ilustrasi ukuran gap. KR 2.1 satuan rupiah, bukan user.

Auto debit muncul di KR 2.1 dan 2.4 karena menjawab dua masalah. '(new)' = usulan analisis ini, belum ada di Raker.

## Slide 17
Penutup. Tiga rekomendasi, masing-masing satu KR, satu owner, satu tanggal. Sengaja tidak lebih dari tiga.

1) RM watch-list: ~90 akun besar pegang 77% AUM dan ~89% uang keluar. Owner Head of Sales (di Raker dia pemilik RM scorecard); tim analytics menyuplai daftar dan alert. Mulai bersamaan RM pilot Januari. Pass kalau netflow akun besar tidak lagi negatif tiap bulan.

2) Auto debit (Raker: Mandiri dan BNI Q1, BCA Q2) + lifecycle email. Owner Product & Tech. Ukuran: repeat rate dari 62,3% ke 68,3% dan share user dengan auto debit.

3) CRM trigger pasca-approval + bonus cair setelah beli asli. Owner Product & Tech bersama Marketing; di Raker Marketing punya alur push 45/60/90 hari untuk user idle.

Tiga keputusan yang diminta: (1) baseline KR 2.1 pakai -28 (created_at) atau -23 (dashboard); (2) rata-rata setahun 2027 atau hanya Desember; (3) konfirmasi owner. Owner Product & Tech adalah usulan, Raker tidak menyebut owner untuk inisiatif produk.

Kalau waktu mepet, cukup slide 2, 3, dan ini.

