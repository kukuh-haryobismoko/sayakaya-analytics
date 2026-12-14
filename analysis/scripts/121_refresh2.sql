-- Q:decisions_by_month
WITH {{BASE}} SELECT FORMAT_DATE('%Y-%m',DATE(l.created_at,'Asia/Jakarta')) m, l.status, COUNT(*) n, COUNT(DISTINCT l.user_id) u FROM `sayakaya.main.user_status_logs` l JOIN U ON U.id=l.user_id WHERE l.origin_status='pending_verification' GROUP BY 1,2 ORDER BY 1,2
-- Q:sla_ga_submit_to_decision
WITH {{BASE}}, S AS (SELECT user_id, MIN(TIMESTAMP_MICROS(event_timestamp)) s FROM `sayakaya.analytics_266759216.events_*` WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND event_name='kyc_success' AND user_id IS NOT NULL GROUP BY 1),
D AS (SELECT l.user_id, l.status, MIN(l.created_at) dt FROM `sayakaya.main.user_status_logs` l WHERE l.origin_status='pending_verification' GROUP BY 1,2),
J AS (SELECT D.status, TIMESTAMP_DIFF(D.dt,S.s,MINUTE)/60.0 h, EXTRACT(DAYOFWEEK FROM DATE(S.s,'Asia/Jakarta')) dow FROM S JOIN D USING(user_id) JOIN U ON U.id=S.user_id WHERE D.dt>=S.s)
SELECT status, COUNT(*) n, ROUND(APPROX_QUANTILES(h,100)[OFFSET(50)],2) p50_h, ROUND(APPROX_QUANTILES(h,100)[OFFSET(90)],2) p90_h, COUNTIF(h>24) over24h, COUNTIF(h>72) over72h FROM J GROUP BY 1
-- Q:sla_by_submit_weekend
WITH {{BASE}}, S AS (SELECT user_id, MIN(TIMESTAMP_MICROS(event_timestamp)) s FROM `sayakaya.analytics_266759216.events_*` WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND event_name='kyc_success' AND user_id IS NOT NULL GROUP BY 1),
D AS (SELECT l.user_id, MIN(l.created_at) dt FROM `sayakaya.main.user_status_logs` l WHERE l.origin_status='pending_verification' GROUP BY 1),
J AS (SELECT TIMESTAMP_DIFF(D.dt,S.s,MINUTE)/60.0 h, EXTRACT(DAYOFWEEK FROM DATE(S.s,'Asia/Jakarta')) dow FROM S JOIN D USING(user_id) JOIN U ON U.id=S.user_id WHERE D.dt>=S.s)
SELECT dow IN (1,7) weekend_submit, COUNT(*) n, ROUND(APPROX_QUANTILES(h,100)[OFFSET(50)],2) p50_h, ROUND(APPROX_QUANTILES(h,100)[OFFSET(90)],2) p90_h FROM J GROUP BY 1
-- Q:bonus_status
WITH {{BASE}}, BX AS (SELECT t.user_id, ANY_VALUE(t.status) st, SUM(t.final_amount) amt FROM `sayakaya.main.transactions` t JOIN U ON U.id=t.user_id WHERE t.type='buy' AND t.payment_method IN ('manual_bonus','bonus') AND t.status IN ('completed','completed_payment','verified','verified_by_operational') GROUP BY t.user_id)
SELECT COUNT(*) bonus_users_ok_status, COUNTIF(B.user_id IS NULL) never_paid, SUM(IF(B.user_id IS NULL,amt,0)) idr_never_paid FROM BX LEFT JOIN B USING(user_id)
-- Q:act30_mature
WITH {{BASE}}, W AS (SELECT B.user_id, (SELECT COUNT(DISTINCT A.d) FROM A WHERE A.user_id=B.user_id AND A.d>DATE(B.first_buy) AND A.d<=DATE_ADD(DATE(B.first_buy),INTERVAL 30 DAY)) act30,
  (SELECT MAX(d) FROM A WHERE A.user_id=B.user_id) last_d, DATE_DIFF(DATE '2026-12-13',DATE(B.first_buy),DAY) age FROM B)
SELECT CASE WHEN act30=0 THEN '0' WHEN act30=1 THEN '1' WHEN act30<=3 THEN '2-3' ELSE '4+' END b, COUNT(*) n, COUNTIF(DATE_DIFF(DATE '2026-12-13',last_d,DAY)>90) churn FROM W WHERE age>=120 GROUP BY 1 ORDER BY 1
-- Q:aum_latest
SELECT DATE_SUB(DATE(created_at),INTERVAL 1 DAY) d, ROUND(SUM(amount)/1e9,1) aum_bn FROM `sayakaya.mi_fee_logs.portfolio_fix` WHERE DATE(created_at)>='2026-12-03' GROUP BY 1 ORDER BY 1
