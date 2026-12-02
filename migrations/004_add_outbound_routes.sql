-- Migration: Add outbound (China -> node) route columns to servers table
-- Run locally:  npx wrangler d1 execute server-monitor-db --local --file=migrations/004_add_outbound_routes.sql
-- Run remotely: npx wrangler d1 execute server-monitor-db --remote --file=migrations/004_add_outbound_routes.sql

ALTER TABLE servers ADD COLUMN route_go_ct TEXT DEFAULT '';
ALTER TABLE servers ADD COLUMN route_go_cu TEXT DEFAULT '';
ALTER TABLE servers ADD COLUMN route_go_cm TEXT DEFAULT '';
ALTER TABLE servers ADD COLUMN route_go_meta TEXT DEFAULT '';
