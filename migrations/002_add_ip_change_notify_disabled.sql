-- Migration: Add per-node IP change notification disable flag to servers table
-- Run locally:  npx wrangler d1 execute server-monitor-db --local --file=migrations/002_add_ip_change_notify_disabled.sql
-- Run remotely: npx wrangler d1 execute server-monitor-db --remote --file=migrations/002_add_ip_change_notify_disabled.sql

ALTER TABLE servers ADD COLUMN ip_change_notify_disabled TEXT DEFAULT '0';
