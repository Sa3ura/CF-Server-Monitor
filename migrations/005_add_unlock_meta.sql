-- Migration: Add streaming / AI unlock check results to servers table
-- Run locally:  npx wrangler d1 execute server-monitor-db --local --file=migrations/005_add_unlock_meta.sql
-- Run remotely: npx wrangler d1 execute server-monitor-db --remote --file=migrations/005_add_unlock_meta.sql

ALTER TABLE servers ADD COLUMN unlock_meta TEXT DEFAULT '';
