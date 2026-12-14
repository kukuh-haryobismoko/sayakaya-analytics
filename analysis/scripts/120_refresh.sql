-- Refresh for non-technical deck, cutoff 2026-12-13 (WIB). Run: python3 q2.py 110_refresh.sql
-- Q:funnel
WITH {{BASE}}, L AS (SELECT user_id, MAX(d) last_d FROM A GROUP BY 1)
SELECT COUNT(*) reg, COUNTIF(verification_status IN ('verified','failed')) submitted, COUNTIF(verification_status='verified') approved, COUNTIF(verification_status='failed') rejected,
 COUNTIF(B.user_id IS NOT NULL) investors, COUNTIF(B.buy_days>=2) repeat_inv,
 COUNTIF(B.user_id IS NOT NULL AND DATE_DIFF(DATE '2026-12-13',L.last_d,DAY)<=90) active, COUNTIF(B.user_id IS NOT NULL AND DATE_DIFF(DATE '2026-12-13',L.last_d,DAY)>90) churned,
 COUNTIF(verification_status='verified' AND B.user_id IS NULL) approved_never_bought
FROM U LEFT JOIN B ON B.user_id=U.id LEFT JOIN L ON L.user_id=U.id
-- Q:kyc_month
WITH {{BASE}}
SELECT FORMAT_DATE('%Y-%m',DATE(reg_at)) m, COUNT(*) reg, COUNTIF(verification_status IN ('verified','failed')) submitted, COUNTIF(verification_status='verified') approved,
 COUNTIF(verification_status='failed') rejected, COUNTIF(verification_status='unverified') not_finished, COUNTIF(B.user_id IS NOT NULL) investors
FROM U LEFT JOIN B ON B.user_id=U.id WHERE DATE(reg_at)>='2026-01-01' GROUP BY 1 ORDER BY 1
-- Q:reject_month
WITH C AS (SELECT user_id, DATE_TRUNC(DATE(created_at),MONTH) m, CASE
    WHEN REGEXP_CONTAINS(LOWER(remark), r'rekening') THEN 'Bank account'
    WHEN REGEXP_CONTAINS(LOWER(remark), r'tanda tangan') THEN 'Signature'
    WHEN REGEXP_CONTAINS(LOWER(remark), r'selfie') THEN 'Selfie'
    WHEN REGEXP_CONTAINS(LOWER(remark), r'ktp') THEN 'ID card (KTP)'
    WHEN REGEXP_CONTAINS(LOWER(remark), r'nama|email|hp|telepon|alamat|npwp|pekerjaan|penghasilan') THEN 'Data mismatch'
    ELSE 'Other' END cat FROM `sayakaya.main.user_remarks` WHERE created_at < DATETIME '2026-12-13 17:00:00')
SELECT FORMAT_DATE('%Y-%m',m) m, cat, COUNT(*) remarks, COUNT(DISTINCT user_id) users FROM C WHERE m>='2026-01-01' GROUP BY 1,2 ORDER BY 1,2
-- Q:approve_week
WITH {{BASE}}, D AS (SELECT l.user_id, DATETIME(MIN(l.created_at),'Asia/Jakarta') dt FROM `sayakaya.main.user_status_logs` l WHERE l.origin_status='pending_verification' AND l.status='verified' GROUP BY 1)
SELECT DATE_TRUNC(DATE(D.dt),WEEK(MONDAY)) wk, COUNT(*) n, COUNTIF(B.first_buy>=D.dt AND B.first_buy<=DATETIME_ADD(D.dt,INTERVAL 7 DAY)) bought7, COUNTIF(B.user_id IS NOT NULL AND B.first_buy>=D.dt) bought_any
FROM D JOIN U ON U.id=D.user_id LEFT JOIN B ON B.user_id=D.user_id WHERE D.dt>=DATETIME '2026-07-21' GROUP BY 1 ORDER BY 1
-- Q:act30
WITH {{BASE}}, W AS (SELECT B.user_id, (SELECT COUNT(*) FROM A WHERE A.user_id=B.user_id AND A.d>DATE(B.first_buy) AND A.d<=DATE_ADD(DATE(B.first_buy),INTERVAL 30 DAY)) act30,
  (SELECT MAX(d) FROM A WHERE A.user_id=B.user_id) last_d, DATE_DIFF(DATE '2026-12-13',DATE(B.first_buy),DAY) age FROM B)
SELECT CASE WHEN act30=0 THEN '0' WHEN act30=1 THEN '1' WHEN act30<=3 THEN '2-3' ELSE '4+' END b, COUNT(*) n, COUNTIF(DATE_DIFF(DATE '2026-12-13',last_d,DAY)>90) churn FROM W GROUP BY 1 ORDER BY 1
-- Q:mature
WITH {{BASE}} SELECT COUNT(*) mature, COUNTIF(buy_days>=2) repeat_inv FROM B WHERE DATE_DIFF(DATE '2026-12-13',DATE(first_buy),DAY)>=120
-- Q:kyc_app
WITH {{BASE}}, E AS (SELECT e.platform, e.event_name, e.user_id FROM `sayakaya.analytics_266759216.events_*` e WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND e.event_name IN ('kyc_start','kyc_success'))
SELECT platform, COUNT(DISTINCT IF(event_name='kyc_start',E.user_id,NULL)) started, COUNT(DISTINCT IF(event_name='kyc_success',E.user_id,NULL)) submitted FROM E JOIN U ON U.id=E.user_id GROUP BY 1
-- Q:netflow_month
WITH fxd AS (SELECT d, r.rate FROM (SELECT rate, rate_date, IFNULL(LEAD(rate_date) OVER (ORDER BY rate_date), DATE '2100-01-01') AS nxt FROM `sayakaya.main.fx_rates`) r, UNNEST(GENERATE_DATE_ARRAY(r.rate_date, DATE_SUB(LEAST(r.nxt, DATE '2026-12-16'), INTERVAL 1 DAY))) d), H AS (SELECT sid_code FROM UNNEST([{{HNWI}}]) sid_code)
SELECT FORMAT_DATE('%Y-%m',DATE(t.created_at,'Asia/Jakarta')) m, IF(h.sid_code IS NOT NULL,'hnwi','other') seg,
 ROUND(SUM(IF(t.type='buy',t.final_amount*IF(f.currency='USD',fx.rate,1),0))/1e9,2) buy_bn, ROUND(SUM(IF(t.type='sell',t.final_amount*IF(f.currency='USD',fx.rate,1),0))/1e9,2) sell_bn,
 ROUND(SUM(IF(t.type='buy' AND IFNULL(t.payment_method,'') IN ('manual_bonus','bonus'),t.final_amount*IF(f.currency='USD',fx.rate,1),0))/1e9,2) bonus_bn
FROM `sayakaya.main.transactions` t JOIN `sayakaya.main.users` u ON u.id=t.user_id LEFT JOIN H h ON h.sid_code=u.sid_code LEFT JOIN `sayakaya.main.funds` f ON f.id=t.fund_id LEFT JOIN fxd fx ON fx.d=DATE(t.created_at,'Asia/Jakarta')
WHERE t.status='completed' AND t.type IN ('buy','sell') AND t.created_at>=TIMESTAMP '2025-12-31 17:00:00' AND t.created_at<TIMESTAMP '2026-12-13 17:00:00' AND IFNULL(u.sid_code,'') NOT IN ({{EMP}}) AND (u.referrer_code IS NULL OR UPPER(TRIM(u.referrer_code)) NOT IN ('RAIZ','RAIZKAYA'))
GROUP BY 1,2 ORDER BY 1,2
