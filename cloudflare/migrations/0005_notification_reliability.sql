-- Migration 0005: Notification Reliability & Idempotency Tracking
-- 1. Adds restock_count to catalog_products for durable availability-event generation (Rule 8).
-- 2. Adds status, provider_id, and error to notification_logs for multi-stage delivery tracking (Section 7).

ALTER TABLE catalog_products ADD COLUMN restock_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE notification_logs ADD COLUMN status TEXT NOT NULL DEFAULT 'accepted';
ALTER TABLE notification_logs ADD COLUMN provider_id TEXT;
ALTER TABLE notification_logs ADD COLUMN error TEXT;
