-- Leak 1/2 event breakdown, cutoff 2026-12-13 (WIB). Run: python3 q2.py 123_leak_events.sql
-- Q:leak1_screens
WITH {{BASE}}, C AS (SELECT id user_id, reg_at dt FROM U WHERE reg_at>=DATETIME '2026-10-01'),
E AS (SELECT e.user_id, IF(e.event_name='screen_view',(SELECT value.string_value FROM UNNEST(event_params) WHERE key='firebase_screen'),e.event_name) it, DATETIME(TIMESTAMP_MICROS(e.event_timestamp),'Asia/Jakarta') ts
  FROM `sayakaya.analytics_266759216.events_*` e WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND e.user_id IS NOT NULL AND e.event_name IN ('screen_view','register_success','kyc_start','kyc_success'))
SELECT it, COUNT(DISTINCT E.user_id) u, (SELECT COUNT(*) FROM C) cohort FROM E JOIN C ON C.user_id=E.user_id AND E.ts>=C.dt GROUP BY 1 HAVING u>=20 ORDER BY u DESC
-- Q:leak2_events
WITH {{BASE}}, D AS (SELECT l.user_id, DATETIME(MIN(l.created_at),'Asia/Jakarta') dt FROM `sayakaya.main.user_status_logs` l WHERE l.origin_status='pending_verification' AND l.status='verified' GROUP BY 1),
C AS (SELECT D.user_id, D.dt, B.first_buy FROM D JOIN U ON U.id=D.user_id LEFT JOIN B ON B.user_id=D.user_id WHERE D.dt>=DATETIME '2026-10-01'),
E AS (SELECT e.user_id, IF(e.event_name='screen_view',(SELECT value.string_value FROM UNNEST(event_params) WHERE key='firebase_screen'),e.event_name) it, DATETIME(TIMESTAMP_MICROS(e.event_timestamp),'Asia/Jakarta') ts
  FROM `sayakaya.analytics_266759216.events_*` e WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND e.user_id IS NOT NULL)
SELECT it, COUNT(DISTINCT E.user_id) u, (SELECT COUNT(*) FROM C) cohort, (SELECT COUNTIF(first_buy>=dt) FROM C) bought FROM E JOIN C ON C.user_id=E.user_id AND E.ts>=C.dt GROUP BY 1 HAVING u>=15 ORDER BY u DESC
-- Q:leak2_any
WITH {{BASE}}, D AS (SELECT l.user_id, DATETIME(MIN(l.created_at),'Asia/Jakarta') dt FROM `sayakaya.main.user_status_logs` l WHERE l.origin_status='pending_verification' AND l.status='verified' GROUP BY 1),
C AS (SELECT D.user_id, D.dt, B.first_buy FROM D JOIN U ON U.id=D.user_id LEFT JOIN B ON B.user_id=D.user_id WHERE D.dt>=DATETIME '2026-10-01'),
E AS (SELECT DISTINCT e.user_id, DATETIME(TIMESTAMP_MICROS(e.event_timestamp),'Asia/Jakarta') ts FROM `sayakaya.analytics_266759216.events_*` e WHERE _TABLE_SUFFIX BETWEEN '20261001' AND '20261213' AND e.user_id IS NOT NULL AND e.event_name IN ('session_start','screen_view'))
SELECT COUNT(DISTINCT C.user_id) cohort, COUNT(DISTINCT IF(first_buy>=dt,C.user_id,NULL)) bought, COUNT(DISTINCT IF(E.ts>=C.dt,C.user_id,NULL)) opened_after, COUNT(DISTINCT IF(E.ts>=C.dt AND IFNULL(first_buy,DATETIME '2999-01-01')>=C.dt,C.user_id,NULL)) opened_nb FROM C LEFT JOIN E ON E.user_id=C.user_id
