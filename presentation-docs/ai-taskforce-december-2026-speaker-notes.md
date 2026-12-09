# AI Taskforce update, December 2026 - speaker notes
All figures: window 16 Nov-9 Dec 2026 unless stated. Sources: git history, dashboard_audit_log, BigQuery JOBS_BY_PROJECT, GitHub Actions.
1. Cover. Recap first, then what is new since the 19 Nov update.
2. Timeline Jul to Dec. Tab counts (10, 28) are from the July and September decks.
3. Four jobs: build, answer, watch, check. Hours saved are not measured, so none is claimed.
4. Nov results restated (224 changes, 1.9x, -70% bill estimate, 8 of 11). Nov bill figure is an estimate, not an invoice.
5. 22 product changes = 29 commits minus 5 Nov board-deck and 2 booth-roster commits. Commits measure activity, not features. 9 users excludes owner/test/admin accounts. No new AI feature this period.
6. bq-alert live 24 Nov, 5-minute check, feature-use only after 26 Nov.
7. Cost = ESTIMATE: billed bytes minus 1 TiB free x US$7.50/TiB x Rp 18,050; storage excluded; rolling 30-day windows, not calendar months, so not comparable to the Nov deck's calendar figures. Cause of users/campaigns growth unconfirmed. No billing access for the owner.
8. Revenue trend and PWC revenue counted inactive funds (fixed 7 Dec); MIS AUM USD conversion aligned (4 Dec); portfolio USD rate T-1 (8 Dec). No figures shown on purpose.
9. Statement email, custom email (2 sent), portfolio PDF redesign (23 Nov). Custom email approval step: not confirmed.
10. CI cron 22:30 UTC = 05:30 WIB, 5 of 5 runs OK (5-9 Dec). Fallback is a Mac cron job: single point of failure.
11. Weekly actions 36/80/60/65 (last week partial, 3 days). Digest, anomaly scan and Monthly Review views are not logged. One user = 77%.
12. Watch-outs.
13. Next steps are a working list, not commitments.
