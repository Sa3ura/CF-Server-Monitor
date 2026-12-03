-- 节点级「不参与去程定时检测」开关
-- Run locally:  npx wrangler d1 execute server-monitor-db --local --file=migrations/006_add_route_go_schedule_disabled.sql
-- Run remotely: npx wrangler d1 execute server-monitor-db --remote --file=migrations/006_add_route_go_schedule_disabled.sql

ALTER TABLE servers ADD COLUMN route_go_schedule_disabled TEXT DEFAULT '0';
