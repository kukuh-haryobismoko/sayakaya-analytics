# Catatan per slide — Funnel Lifecycle (data sampai 13 Des 2026)

**Sumber umum:** BigQuery project `sayakaya`: `main.users`, `main.transactions`, `main.user_status_logs`, event GA4 (`analytics_266759216`). Akun RAIZ/RAIZKAYA, akun besar (HNWI), dan 281 SID karyawan dikeluarkan (daftar: sheet SRIKAYA tab November: `SRIKAYA NOVEMBER 2026` dan `data penambahan November`). Target KR dari deck Raker (`SayaKaya Raker.pdf`, hal. 35–40). Query: `analysis/scripts/120–122_refresh*.sql`.

| # | Slide | Apa yang ditunjukkan | Angka asli | Sumber |
|---|---|---|---|---|
| 1 | Judul | Product & Tech 2027, Objective 2 | Data sampai 13 Des 2026 | — |
| 2 | Per 100 pendaftar | 36 kirim KYC, 27 approved, 5 beli, 3 beli lagi, 1 aktif | Daftar 64.805; kirim KYC 23.449; approved 17.225; investor 3.563; beli ≥2 hari 2.091 (3,2%); aktif ≤90 hari 605 | `users`, `transactions`. Semua waktu, dibulatkan. "Aktif" = transaksi 90 hari terakhir |
| 3 | Tiga kebocoran | Peta alur + 3 leak | Leak 1: 64% (41.356) tidak kirim KYC. Leak 2: 79% (13.683) approved tidak beli. Leak 3: 83% (2.958 dari 3.563) investor diam >90 hari | Funnel di atas |
| 4 | KYC per bulan | Daftar naik, tapi yang lanjut beli turun | Sep: 131 daftar, 39% beli. Okt: 491, 16%. Nov: 998, 12%. Des 1–13: 512, 6% (belum matang) | `users`, `user_status_logs`, `transactions` |
| 5 | Alasan penolakan KYC | Rekening bank dan KTP paling banyak | 73% = bank + KTP. Catatan tolak Nov 165 vs Sep 20 (8×) | Catatan reviewer di `user_status_logs`, dihitung per user per bulan |
| 6 | Akar Leak 1 | Sebab: tidak mulai KYC; foto/bank ditolak; tolak jarang kembali; antrean review BUKAN sebab | 79% yang buka KYC di app selesai (1.378/1.740). Android 78% (943/1.208) vs iOS 82% (435/532). Tolak lalu beli ±1 dari 20 (angka lama 4,8%, belum dihitung ulang). Keputusan: setengah <10 menit; 10% terlambat weekend 16 jam vs hari kerja 2 jam (n=1.375) | GA4 `kyc_success` → perubahan status pertama di `user_status_logs`. Jam kalender, akun besar dikeluarkan |
| 7 | Approved tapi tidak beli | Beli ≤7 hari setelah approve turun | 30% (44/149, Jul–Sep), 12% (88/755, 5 Okt–22 Nov), 7% (11/147, 23–29 Nov). Approved belum pernah beli 13.683. Bonus: 3.495 dari 5.914 tidak pernah bayar sendiri (Rp272 jt) | `transactions` (beli asli, bukan bonus), per minggu approve |
| 8 | Akar Leak 2 | Pendaftar baru kurang siap; bonus bukan beli asli; tidak ada follow-up setelah approve; payment ribet = dugaan | Daftar 131 → 491 → 998; yang beli 39% → 16% → 12% | Slide 4 dan 7. "To verify" = belum ada data |
| 9 | Bulan pertama | Makin aktif di 30 hari pertama, makin kecil kemungkinan diam | Diam 90+ hari: 0 hari aktif 91% (1.472 dari 1.611), 1 hari 87% (832/951), 2–3 hari 82% (502/611), 4+ hari 74% (151/203). 62% mature investor beli ≥2 hari (2.161/3.494). Tiga hari jual besar (25, 26, 30 Nov) Rp60 M; AUM Rp246,7 M (23 Nov) → Rp242,2 M (13 Des) | Investor ≥120 hari riwayat, akun besar dikeluarkan (kecuali angka 62%). AUM = semua user, fund ACTIVE/UPDATE, fund USD × kurs harian (sama dengan kartu Platform AUM dashboard) |
| 10 | Akar Leak 3 | Tidak ada kebiasaan; banyak beli sekali; segelintir akun besar; belum ada pengingat (dugaan) | ±90 akun besar = 77% AUM dan ±89% uang keluar (Sep–Nov). Tiga hari akhir Nov jual Rp60 M | Angka konsentrasi dari analisis 6 Des (belum di-refresh) |
| 11 | Objective, goal, KR 2.1 | Kerangka | Goal ±Rp200 M AUM s/d Des 2027 (Raker Rp206 M: RM 181 + B2B2C 24). KR 2.1: rata-rata netflow >Rp17 M/bulan. Baseline −28 M/bulan (Jan–Nov), 5 dari 11 bulan positif. Gap +45 M/bulan | Raker; netflow = beli − jual completed, semua user, tanggal `created_at` |
| 12 | Netflow bulanan | Grafik + garis goal +17 | Jan +64, Feb −48, Mar +26, Apr −88, Mei −97, Jun −114, Jul −56, Agu +49, Sep −56, Okt +15, Nov 0, Des (1–13) +24. Rata-rata Jan–Nov −27,8 | `transactions`, fund USD × kurs harian. Des turun dari +57 (7 Des) ke +25 karena jual Rp31,6 M pada 8 Des |
| 13 | KR 2.1 dan 2.2 | Now / Goal / Gap + inisiatif | KR 2.1: −28 → >+17 (gap 45). KR 2.2: 10,6% → 25% (gap 14,4 pp) | Target dari Raker. "(new)" = usulan analisis, bukan Raker |
| 14 | KR 2.3 dan 2.4 | Sama | KR 2.3: 79,2% (1.378/1.740) → 87% (gap 7,8 pp). KR 2.4: 61,8% (2.161/3.494) → 68,3% (gap 6,5 pp) | Raker. Baseline Raker KR 2.3 82,6% (beda sumber) |
| 15 | Rekomendasi | 3 langkah + 3 keputusan | Lihat slide 13–14 | Owner Product & Tech adalah usulan, bukan dari Raker |

## Caveat
- Baseline KR 2.1: −28 M (deck, `created_at`, fund USD × kurs, tanpa karyawan) vs −23 M (dashboard lama, `completed_at + 1 hari`, belum dihitung ulang). Putuskan satu.
- Karyawan (281 SID, sheet SRIKAYA November) sudah dikeluarkan dari funnel, KYC, SLA, dan netflow. Tab karyawan Oktober tidak dipakai.
- Semua angka sampai 13 Des 17:00 UTC. Des 1–13 parsial.
- Angka 90 akun / 77% / 89% dan Rp59,2 M dari 7 akun masih dari 6 Des.
- Goal Rp200 M ≠ tabel Raker Rp206 M. Teks KR 2.1 di Raker terpotong, "Des 2027" asumsi.
- KR 2.2 baseline 10,6% = 76/715 (1 Okt–23 Nov) dari deck lama, tidak dihitung ulang. Hitungan mingguan baru: 12% (88/755).
