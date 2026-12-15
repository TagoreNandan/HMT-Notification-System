-- Migration 0004: Stable Product Identity
-- Adds source_product_id to catalog_products for durable deduplication against dynamic encrypted URLs.

ALTER TABLE catalog_products ADD COLUMN source_product_id TEXT;
CREATE INDEX IF NOT EXISTS idx_catalog_products_site_source ON catalog_products(site_name, source_product_id);
