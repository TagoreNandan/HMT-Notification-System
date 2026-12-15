-- Migration 0003: Performance Indexes for Row Read Optimization & Quota Protection

-- Optimize latest snapshot lookup per product (avoids full table scan on snapshots)
CREATE INDEX IF NOT EXISTS idx_snapshots_prod_id ON snapshots(product_id, id DESC);

-- Optimize notification log idempotency checks by event_id and user_id
CREATE INDEX IF NOT EXISTS idx_notification_logs_lookup_evt ON notification_logs(event_id, user_id);

-- Optimize catalog product queries filtered by site and stock status
CREATE INDEX IF NOT EXISTS idx_catalog_products_site_stock ON catalog_products(site_name, in_stock);
