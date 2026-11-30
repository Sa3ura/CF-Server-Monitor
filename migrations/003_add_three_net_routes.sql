-- Migration: Add three-network route type columns to servers table
-- Run locally:  npx wrangler d1 execute server-monitor-db --local --file=migrations/003_add_three_net_routes.sql
-- Run remotely: npx wrangler d1 execute server-monitor-db --remote --file=migrations/003_add_three_net_routes.sql

ALTER TABLE servers ADD COLUMN route_ct TEXT DEFAULT '';
ALTER TABLE servers ADD COLUMN route_cu TEXT DEFAULT '';
ALTER TABLE servers ADD COLUMN route_cm TEXT DEFAULT '';
