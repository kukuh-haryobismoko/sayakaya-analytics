-- Q:daily_flow
SELECT DATE(t.created_at,'Asia/Jakarta') d, ROUND(SUM(IF(t.type='buy',t.final_amount,0))/1e9,1) buy_bn, ROUND(SUM(IF(t.type='sell',t.final_amount,0))/1e9,1) sell_bn
FROM `sayakaya.main.transactions` t WHERE t.status='completed' AND t.type IN ('buy','sell') AND t.created_at>=TIMESTAMP '2026-11-19 17:00:00' AND t.created_at<TIMESTAMP '2026-12-13 17:00:00' GROUP BY 1 ORDER BY 1
-- Q:aum_daily
SELECT DATE_SUB(DATE(created_at),INTERVAL 1 DAY) d, ROUND(SUM(amount)/1e9,1) aum_bn FROM `sayakaya.mi_fee_logs.portfolio_fix` WHERE DATE(created_at) BETWEEN '2026-11-20' AND '2026-12-14' GROUP BY 1 ORDER BY 1
-- Q:mature_inclhnwi
WITH U AS (SELECT id FROM `sayakaya.main.users` WHERE created_at < DATETIME '2026-12-13 17:00:00' AND (referrer_code IS NULL OR UPPER(TRIM(referrer_code)) NOT IN ('RAIZ','RAIZKAYA')) AND IFNULL(sid_code,'') NOT IN ({{EMP}})),
B AS (SELECT t.user_id, DATETIME(MIN(t.created_at),'Asia/Jakarta') fb, COUNT(DISTINCT DATE(t.created_at,'Asia/Jakarta')) bd FROM `sayakaya.main.transactions` t JOIN U ON U.id=t.user_id WHERE t.created_at < TIMESTAMP '2026-12-13 17:00:00' AND t.type='buy' AND t.status IN ('completed','completed_payment','verified','verified_by_operational') AND IFNULL(t.payment_method,'') NOT IN ('manual_bonus','bonus') GROUP BY 1)
SELECT COUNT(*) mature, COUNTIF(bd>=2) rep FROM B WHERE DATE_DIFF(DATE '2026-12-13',DATE(fb),DAY)>=120
