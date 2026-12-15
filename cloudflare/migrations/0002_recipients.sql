-- Migration 0002: Notification Recipient Management & Filtering Preferences

CREATE TABLE IF NOT EXISTS notification_recipients (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    ntfy_topic TEXT,
    email_enabled INTEGER NOT NULL DEFAULT 1,
    ntfy_enabled INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recipients_active ON notification_recipients(active);

CREATE TABLE IF NOT EXISTS notification_recipient_preferences (
    recipient_id INTEGER NOT NULL PRIMARY KEY,
    mode TEXT NOT NULL CHECK(mode IN ('all','selected')),
    FOREIGN KEY(recipient_id) REFERENCES notification_recipients(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notification_recipient_products (
    recipient_id INTEGER NOT NULL,
    catalog_product_id INTEGER NOT NULL,
    PRIMARY KEY(recipient_id, catalog_product_id),
    FOREIGN KEY(recipient_id) REFERENCES notification_recipients(id) ON DELETE CASCADE,
    FOREIGN KEY(catalog_product_id) REFERENCES catalog_products(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_recipient_products_product ON notification_recipient_products(catalog_product_id);
