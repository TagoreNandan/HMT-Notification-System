import {
  CatalogProductRow,
  FullRecipient,
  NotificationEvent,
  NotificationRecipientPreferenceRow,
  NotificationRecipientProductRow,
  NotificationRecipientRow,
  SnapshotRow,
} from "../types";

// D1 Quota Circuit Breaker & Lifecycle Guards
let d1QuotaExhaustedUntil = 0;
let d1QuotaErrorMessage: string | null = null;
let tablesInitialized = false;

export function isD1QuotaExceeded(): boolean {
  return Date.now() < d1QuotaExhaustedUntil;
}

export function getD1QuotaStatus(): { exceeded: boolean; message: string | null; resetAtUtc: string } {
  const exceeded = isD1QuotaExceeded();
  const now = new Date();
  const nextMidnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  return {
    exceeded,
    message: d1QuotaErrorMessage,
    resetAtUtc: nextMidnightUtc.toISOString(),
  };
}

export function markD1QuotaExceeded(errMessage: string): void {
  const now = new Date();
  const nextMidnightUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
  // Pause operations until midnight UTC (00:00 UTC / 5:30 AM IST) when Cloudflare resets the counter.
  // This prevents repeated failing D1 requests every 5 minutes while the platform quota remains exhausted.
  const timeUntilMidnight = Math.max(60 * 1000, nextMidnightUtc.getTime() - now.getTime());
  d1QuotaExhaustedUntil = Date.now() + timeUntilMidnight;
  d1QuotaErrorMessage = errMessage;
  console.error(
    `[D1 CIRCUIT BREAKER ACTIVE] Daily row read quota exceeded. D1 operations paused until ${nextMidnightUtc.toISOString()}: ${errMessage}`
  );
}

export function clearD1QuotaExceeded(): void {
  d1QuotaExhaustedUntil = 0;
  d1QuotaErrorMessage = null;
}

export function resetTablesInitialized(): void {
  tablesInitialized = false;
}

export function checkD1QuotaError(err: any): boolean {
  const msg = String(err?.message || err || "");
  if (
    /code:\s*7500/.test(msg) ||
    msg.includes("daily row read limit") ||
    msg.includes("exceeded D1's free tier daily row read limit") ||
    msg.includes("row read limit")
  ) {
    markD1QuotaExceeded(msg);
    return true;
  }
  return false;
}

export class DBQueries {
  constructor(private db: D1Database) {}

  async initTables(): Promise<void> {
    if (tablesInitialized) return;
    if (isD1QuotaExceeded()) return;

    try {
      await this.db.batch([
        this.db.prepare(`
          CREATE TABLE IF NOT EXISTS catalog_products (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              url TEXT UNIQUE NOT NULL,
              site_name TEXT NOT NULL,
              title TEXT,
              price REAL,
              in_stock INTEGER NOT NULL DEFAULT 0,
              last_seen TEXT NOT NULL,
              created_at TEXT NOT NULL,
              source_product_id TEXT,
              restock_count INTEGER NOT NULL DEFAULT 0
          )
        `),
        this.db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_catalog_products_site_url ON catalog_products(site_name, url)
        `),
        this.db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_catalog_products_site_stock ON catalog_products(site_name, in_stock)
        `),
        this.db.prepare(`
          CREATE INDEX IF NOT EXISTS idx_catalog_products_site_source ON catalog_products(site_name, source_product_id)
        `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS snapshots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            price REAL,
            in_stock INTEGER NOT NULL,
            raw TEXT NOT NULL DEFAULT '{}',
            fetched_at TEXT NOT NULL,
            FOREIGN KEY(product_id) REFERENCES catalog_products(id) ON DELETE CASCADE
        )
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_snapshots_product_fetched ON snapshots(product_id, fetched_at)
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_snapshots_prod_id ON snapshots(product_id, id DESC)
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS change_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            product_id INTEGER NOT NULL,
            snapshot_id INTEGER NOT NULL,
            change_type TEXT NOT NULL,
            old_value TEXT,
            new_value TEXT,
            details TEXT NOT NULL DEFAULT '{}',
            created_at TEXT NOT NULL,
            FOREIGN KEY(product_id) REFERENCES catalog_products(id) ON DELETE CASCADE
        )
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS notification_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL,
            user_id INTEGER NOT NULL DEFAULT 1,
            channel_type TEXT NOT NULL,
            destination TEXT,
            sent_at TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'accepted',
            provider_id TEXT,
            error TEXT,
            UNIQUE(event_id, channel_type, destination, user_id)
        )
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_notification_logs_lookup ON notification_logs(event_id, user_id, channel_type, destination)
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_notification_logs_lookup_evt ON notification_logs(event_id, user_id)
      `),
      this.db.prepare(`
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
        )
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_recipients_active ON notification_recipients(active)
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS notification_recipient_preferences (
            recipient_id INTEGER NOT NULL PRIMARY KEY,
            mode TEXT NOT NULL CHECK(mode IN ('all','selected')),
            FOREIGN KEY(recipient_id) REFERENCES notification_recipients(id) ON DELETE CASCADE
        )
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS notification_recipient_products (
            recipient_id INTEGER NOT NULL,
            catalog_product_id INTEGER NOT NULL,
            PRIMARY KEY(recipient_id, catalog_product_id),
            FOREIGN KEY(recipient_id) REFERENCES notification_recipients(id) ON DELETE CASCADE,
            FOREIGN KEY(catalog_product_id) REFERENCES catalog_products(id) ON DELETE CASCADE
        )
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_recipient_products_product ON notification_recipient_products(catalog_product_id)
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS system_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
      `),
      this.db.prepare(`
        CREATE TABLE IF NOT EXISTS notification_outbox (
            event_id TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            last_error TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        )
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_notification_outbox_status ON notification_outbox(status, created_at)
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_snapshots_prod_id ON snapshots(product_id, id DESC)
      `),
      this.db.prepare(`
        CREATE INDEX IF NOT EXISTS idx_notification_logs_lookup_evt ON notification_logs(event_id, user_id)
      `),
    ]);

    // Ensure the primary user notification recipient is seeded if not present
    try {
      const existingUser = await this.db
        .prepare("SELECT id FROM notification_recipients WHERE email = 'tagorenandan17@gmail.com' LIMIT 1")
        .first();
      if (!existingUser) {
        const nowIso = new Date().toISOString();
        const res = await this.db
          .prepare(
            `INSERT INTO notification_recipients (name, email, ntfy_topic, email_enabled, ntfy_enabled, active, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            "Tagore Nandan",
            "tagorenandan17@gmail.com",
            null,
            1, // email enabled
            0, // ntfy disabled
            1, // active
            nowIso,
            nowIso
          )
          .run();
        const recipId = Number(res?.meta?.last_row_id);
        if (recipId) {
          await this.db
            .prepare("INSERT INTO notification_recipient_preferences (recipient_id, mode) VALUES (?, 'all')")
            .bind(recipId)
            .run();
        }
      }
    } catch (e) {
      // Ignore if DDL/table is not ready or mock doesn't support
    }

    tablesInitialized = true;
  } catch (err: any) {
    if (checkD1QuotaError(err)) {
      console.warn("[initTables] D1 quota exceeded during table initialization. Pausing.");
      return;
    }
    throw err;
  }
}

  // System State Helpers
  async getSystemState(key: string): Promise<string | null> {
    const row = await this.db
      .prepare("SELECT value FROM system_state WHERE key = ? LIMIT 1")
      .bind(key)
      .first<{ value: string }>();
    return row ? row.value : null;
  }

  async setSystemState(key: string, value: string): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT INTO system_state (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .bind(key, value, nowIso)
      .run();
  }

  async deleteSystemState(key: string): Promise<void> {
    await this.db.prepare("DELETE FROM system_state WHERE key = ?").bind(key).run();
  }

  // Catalog Products
  async getAllCatalogProducts(): Promise<CatalogProductRow[]> {
    if (isD1QuotaExceeded()) return [];
    try {
      const { results } = await this.db
        .prepare("SELECT * FROM catalog_products WHERE site_name = 'hmt_in' ORDER BY title ASC")
        .all<CatalogProductRow>();
      return results || [];
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getCatalogProductsMap(): Promise<Map<string, CatalogProductRow>> {
    const map = new Map<string, CatalogProductRow>();
    if (isD1QuotaExceeded()) return map;
    try {
      const { results } = await this.db
        .prepare("SELECT * FROM catalog_products WHERE site_name = 'hmt_in'")
        .all<CatalogProductRow>();
      if (results) {
        for (const row of results) {
          map.set(row.url, row);
        }
      }
      return map;
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getCatalogProductsByUrls(urls: string[]): Promise<Map<string, CatalogProductRow>> {
    const map = new Map<string, CatalogProductRow>();
    if (!urls || urls.length === 0 || isD1QuotaExceeded()) return map;

    try {
      const uniqueUrls = Array.from(new Set(urls.filter(Boolean)));
      const chunkSize = 50;
      for (let i = 0; i < uniqueUrls.length; i += chunkSize) {
        const chunk = uniqueUrls.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(",");
        const { results } = await this.db
          .prepare(
            `SELECT * FROM catalog_products WHERE url IN (${placeholders})`
          )
          .bind(...chunk)
          .all<CatalogProductRow>();

        if (results) {
          for (const row of results) {
            map.set(row.url, row);
          }
        }
      }
      return map;
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getCatalogProductsByItems(
    items: Array<{ source_product_id?: string; url: string }>
  ): Promise<{ bySourceId: Map<string, CatalogProductRow>; byUrl: Map<string, CatalogProductRow> }> {
    const bySourceId = new Map<string, CatalogProductRow>();
    const byUrl = new Map<string, CatalogProductRow>();
    if (!items || items.length === 0 || isD1QuotaExceeded()) {
      return { bySourceId, byUrl };
    }

    try {
      const sourceIds = Array.from(
        new Set(
          items
            .map((i) => i.source_product_id)
            .filter((id): id is string => Boolean(id) && id !== "unknown")
        )
      );
      const urls = Array.from(new Set(items.map((i) => i.url).filter(Boolean)));

      // 1. Query by source_product_id if present (fast index lookup)
      if (sourceIds.length > 0) {
        const chunkSize = 50;
        for (let i = 0; i < sourceIds.length; i += chunkSize) {
          const chunk = sourceIds.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => "?").join(",");
          const { results } = await this.db
            .prepare(
              `SELECT * FROM catalog_products WHERE site_name = 'hmt_in' AND source_product_id IN (${placeholders})`
            )
            .bind(...chunk)
            .all<CatalogProductRow>();

          if (results) {
            for (const row of results) {
              if (row.source_product_id) bySourceId.set(row.source_product_id, row);
              byUrl.set(row.url, row);
            }
          }
        }
      }

      // 2. Query by URL for items not found by source_product_id
      const remainingUrls = urls.filter((u) => !byUrl.has(u));
      if (remainingUrls.length > 0) {
        const chunkSize = 50;
        for (let i = 0; i < remainingUrls.length; i += chunkSize) {
          const chunk = remainingUrls.slice(i, i + chunkSize);
          const placeholders = chunk.map(() => "?").join(",");
          const { results } = await this.db
            .prepare(
              `SELECT * FROM catalog_products WHERE url IN (${placeholders})`
            )
            .bind(...chunk)
            .all<CatalogProductRow>();

          if (results) {
            for (const row of results) {
              if (row.source_product_id) bySourceId.set(row.source_product_id, row);
              byUrl.set(row.url, row);
            }
          }
        }
      }

      return { bySourceId, byUrl };
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getCatalogProductsCount(): Promise<number> {
    const res = await this.db
      .prepare("SELECT COUNT(*) as cnt FROM catalog_products WHERE site_name = 'hmt_in'")
      .first<{ cnt: number }>();
    return res?.cnt || 0;
  }

  async getCatalogProductByUrl(url: string): Promise<CatalogProductRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM catalog_products WHERE url = ? LIMIT 1")
        .bind(url)
        .first<CatalogProductRow>()) || null
    );
  }

  async getCatalogProductBySourceId(sourceProductId: string, siteName = "hmt_in"): Promise<CatalogProductRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM catalog_products WHERE site_name = ? AND source_product_id = ? LIMIT 1")
        .bind(siteName, sourceProductId)
        .first<CatalogProductRow>()) || null
    );
  }

  async getCatalogProductById(id: number): Promise<CatalogProductRow | null> {
    return (
      (await this.db
        .prepare("SELECT * FROM catalog_products WHERE id = ? LIMIT 1")
        .bind(id)
        .first<CatalogProductRow>()) || null
    );
  }

  async insertCatalogProduct(
    url: string,
    siteName: string,
    title: string,
    price: number | null,
    inStock: boolean,
    nowIso: string,
    sourceProductId?: string | null,
    restockCount = 0
  ): Promise<CatalogProductRow> {
    await this.db
      .prepare(
        `INSERT INTO catalog_products (url, site_name, title, price, in_stock, last_seen, created_at, source_product_id, restock_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(url, siteName, title, price, inStock ? 1 : 0, nowIso, nowIso, sourceProductId || null, restockCount)
      .run();

    const inserted = sourceProductId
      ? await this.getCatalogProductBySourceId(sourceProductId, siteName)
      : await this.getCatalogProductByUrl(url);
    if (!inserted) {
      const fallback = await this.getCatalogProductByUrl(url);
      if (!fallback) throw new Error(`Failed to insert catalog product: ${url}`);
      return fallback;
    }
    return inserted;
  }

  async updateCatalogProduct(
    id: number,
    title: string,
    price: number | null,
    inStock: boolean,
    nowIso: string,
    url?: string,
    sourceProductId?: string | null,
    restockCount?: number
  ): Promise<void> {
    if (restockCount !== undefined) {
      await this.db
        .prepare(
          `UPDATE catalog_products 
           SET title = ?, price = ?, in_stock = ?, last_seen = ?, url = COALESCE(?, url), source_product_id = COALESCE(?, source_product_id), restock_count = ? 
           WHERE id = ?`
        )
        .bind(title, price, inStock ? 1 : 0, nowIso, url || null, sourceProductId || null, restockCount, id)
        .run();
    } else if (url && sourceProductId) {
      await this.db
        .prepare(
          `UPDATE catalog_products 
           SET title = ?, price = ?, in_stock = ?, last_seen = ?, url = ?, source_product_id = ? 
           WHERE id = ?`
        )
        .bind(title, price, inStock ? 1 : 0, nowIso, url, sourceProductId, id)
        .run();
    } else if (url) {
      await this.db
        .prepare(
          `UPDATE catalog_products 
           SET title = ?, price = ?, in_stock = ?, last_seen = ?, url = ? 
           WHERE id = ?`
        )
        .bind(title, price, inStock ? 1 : 0, nowIso, url, id)
        .run();
    } else {
      await this.db
        .prepare(
          `UPDATE catalog_products 
           SET title = ?, price = ?, in_stock = ?, last_seen = ? 
           WHERE id = ?`
        )
        .bind(title, price, inStock ? 1 : 0, nowIso, id)
        .run();
    }
  }

  // Snapshots & Change Events
  async getLatestSnapshot(productId: number): Promise<SnapshotRow | null> {
    return (
      (await this.db
        .prepare(
          "SELECT * FROM snapshots WHERE product_id = ? ORDER BY fetched_at DESC LIMIT 1"
        )
        .bind(productId)
        .first<SnapshotRow>()) || null
    );
  }

  async getLatestSnapshotsForProductIds(productIds: number[]): Promise<Map<number, SnapshotRow>> {
    const map = new Map<number, SnapshotRow>();
    if (!productIds || productIds.length === 0 || isD1QuotaExceeded()) return map;

    try {
      const uniqueIds = Array.from(new Set(productIds));
      const chunkSize = 50;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(",");
        const { results } = await this.db
          .prepare(
            `SELECT s.* FROM snapshots s
             INNER JOIN (
               SELECT product_id, MAX(id) as max_id
               FROM snapshots
               WHERE product_id IN (${placeholders})
               GROUP BY product_id
             ) latest ON s.id = latest.max_id`
          )
          .bind(...chunk)
          .all<SnapshotRow>();

        if (results) {
          for (const row of results) {
            map.set(row.product_id, row);
          }
        }
      }
      return map;
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getLatestSnapshotsMap(): Promise<Map<number, SnapshotRow>> {
    const map = new Map<number, SnapshotRow>();
    if (isD1QuotaExceeded()) return map;

    try {
      const { results } = await this.db
        .prepare(
          `SELECT s.* FROM snapshots s
           INNER JOIN (
             SELECT product_id, MAX(id) as max_id
             FROM snapshots
             GROUP BY product_id
           ) latest ON s.id = latest.max_id`
        )
        .all<SnapshotRow>();

      if (results) {
        for (const row of results) {
          map.set(row.product_id, row);
        }
      }
      return map;
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async insertSnapshot(
    productId: number,
    title: string,
    price: number | null,
    inStock: boolean,
    rawJson: string,
    fetchedAtIso: string
  ): Promise<number> {
    const res = await this.db
      .prepare(
        `INSERT INTO snapshots (product_id, title, price, in_stock, raw, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(productId, title, price, inStock ? 1 : 0, rawJson, fetchedAtIso)
      .run();

    return Number(res.meta.last_row_id);
  }

  async insertChangeEvent(
    productId: number,
    snapshotId: number,
    changeType: string,
    oldValue: string | null,
    newValue: string | null,
    detailsJson: string,
    createdAtIso: string
  ): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO change_events (product_id, snapshot_id, change_type, old_value, new_value, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        productId,
        snapshotId,
        changeType,
        oldValue,
        newValue,
        detailsJson,
        createdAtIso
      )
      .run();
  }

  // Notification Log & Idempotency
  async logNotificationAttempt(
    eventId: string,
    userId: number,
    channelType: string,
    destination: string | null,
    sentAtIso: string,
    status = "accepted",
    providerId: string | null = null,
    error: string | null = null
  ): Promise<boolean> {
    try {
      await this.db
        .prepare(
          `INSERT INTO notification_logs (event_id, user_id, channel_type, destination, sent_at, status, provider_id, error)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(eventId, userId, channelType, destination, sentAtIso, status, providerId, error)
        .run();
      return true;
    } catch (err: any) {
      if (err?.message?.includes("UNIQUE constraint failed")) {
        // If previous attempt failed, allow atomic reclaim for retry
        try {
          const updateRes = await this.db
            .prepare(
              `UPDATE notification_logs 
               SET status = 'attempted', sent_at = ?, error = NULL 
               WHERE event_id = ? AND user_id = ? AND channel_type = ? AND (destination = ? OR (destination IS NULL AND ? IS NULL))
                 AND (status = 'failed' OR (status = 'attempted' AND sent_at < ?))`
            )
            .bind(
              sentAtIso,
              eventId,
              userId,
              channelType,
              destination,
              destination,
              new Date(Date.now() - 10 * 60 * 1000).toISOString()
            )
            .run();
          const changes = updateRes?.meta?.changes ?? 0;
          return changes > 0;
        } catch {
          return false;
        }
      }
      throw err;
    }
  }

  async updateNotificationLogStatus(
    eventId: string,
    userId: number,
    channelType: string,
    destination: string | null,
    status: string,
    providerId: string | null = null,
    error: string | null = null
  ): Promise<void> {
    try {
      await this.db
        .prepare(
          `UPDATE notification_logs 
           SET status = ?, provider_id = ?, error = ? 
           WHERE event_id = ? AND user_id = ? AND channel_type = ? AND (destination = ? OR (destination IS NULL AND ? IS NULL))`
        )
        .bind(status, providerId, error, eventId, userId, channelType, destination, destination)
        .run();
    } catch (err: any) {
      checkD1QuotaError(err);
      console.warn(`Could not update notification log status for ${eventId}:`, err);
    }
  }

  async isNotificationLogged(
    eventId: string,
    userId: number,
    channelType: string,
    destination: string | null
  ): Promise<boolean> {
    if (isD1QuotaExceeded()) return false;
    try {
      const row = await this.db
        .prepare(
          `SELECT id, status FROM notification_logs 
           WHERE event_id = ? AND user_id = ? AND channel_type = ? AND (destination = ? OR (destination IS NULL AND ? IS NULL))
           LIMIT 1`
        )
        .bind(eventId, userId, channelType, destination, destination)
        .first<{ id: number; status: string }>();
      return !!row && row.status !== "failed";
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getLoggedNotificationSet(eventIds: string[]): Promise<Set<string>> {
    const set = new Set<string>();
    if (!eventIds || eventIds.length === 0 || isD1QuotaExceeded()) return set;

    try {
      const uniqueIds = Array.from(new Set(eventIds));
      const chunkSize = 50;
      for (let i = 0; i < uniqueIds.length; i += chunkSize) {
        const chunk = uniqueIds.slice(i, i + chunkSize);
        const placeholders = chunk.map(() => "?").join(",");
        const { results } = await this.db
          .prepare(
            `SELECT event_id, user_id, channel_type, destination, status
             FROM notification_logs
             WHERE event_id IN (${placeholders})`
          )
          .bind(...chunk)
          .all<{ event_id: string; user_id: number; channel_type: string; destination: string | null; status: string }>();

        if (results) {
          for (const row of results) {
            if (row.status !== "failed") {
              const destKey = row.destination || "null";
              set.add(`${row.event_id}:${row.user_id}:${row.channel_type}:${destKey}`);
            }
          }
        }
      }
      return set;
    } catch (err: any) {
      if (!checkD1QuotaError(err)) {
        console.warn("Failed to batch query notification logs:", err);
      }
      return set;
    }
  }

  // Catalog Status & Meta
  // Notification outbox: events are persisted before delivery and retried until every channel accepts them.
  async enqueueNotificationEvent(event: NotificationEvent): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO notification_outbox (event_id, payload, status, attempts, created_at, updated_at)
         VALUES (?, ?, 'pending', 0, ?, ?)`
      )
      .bind(event.event_id, JSON.stringify(event), nowIso, nowIso)
      .run();
  }

  async getPendingOutboxEvents(limit: number): Promise<NotificationEvent[]> {
    const { results } = await this.db
      .prepare(
        `SELECT payload FROM notification_outbox WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?`
      )
      .bind(limit)
      .all<{ payload: string }>();
    const events: NotificationEvent[] = [];
    for (const row of results || []) {
      try {
        events.push(JSON.parse(row.payload) as NotificationEvent);
      } catch {
        // Unparseable payload; skip it rather than block the queue.
      }
    }
    return events;
  }

  async markOutboxResult(eventId: string, delivered: boolean, error: string | null, maxAttempts: number): Promise<void> {
    const nowIso = new Date().toISOString();
    if (delivered) {
      await this.db
        .prepare(`UPDATE notification_outbox SET status = 'done', last_error = NULL, updated_at = ? WHERE event_id = ?`)
        .bind(nowIso, eventId)
        .run();
      return;
    }
    await this.db
      .prepare(
        `UPDATE notification_outbox
         SET attempts = attempts + 1,
             last_error = ?,
             updated_at = ?,
             status = CASE WHEN attempts + 1 >= ? THEN 'abandoned' ELSE 'pending' END
         WHERE event_id = ?`
      )
      .bind(error, nowIso, maxAttempts, eventId)
      .run();
  }

  // Products that vanished from a successful full listing can't be bought, so stop reporting them in stock.
  async markUnlistedProductsOutOfStock(listedIds: number[], nowIso: string): Promise<number> {
    if (listedIds.length === 0) return 0;
    const { results } = await this.db
      .prepare(`SELECT id FROM catalog_products WHERE site_name = 'hmt_in' AND in_stock = 1`)
      .all<{ id: number }>();
    const listed = new Set(listedIds);
    const stale = (results || []).map((r) => r.id).filter((id) => !listed.has(id));
    for (const id of stale) {
      await this.db
        .prepare(`UPDATE catalog_products SET in_stock = 0, last_seen = ? WHERE id = ?`)
        .bind(nowIso, id)
        .run();
    }
    return stale.length;
  }

  async getCatalogStatus(): Promise<{
    total_watches: number;
    in_stock: number;
    out_of_stock: number;
    unknown_count: number;
    last_catalog_sync: string | null;
    last_poll: string | null;
    last_poll_attempt: string | null;
    next_poll_seconds: number;
    active_recipients: number;
  }> {
    if (isD1QuotaExceeded()) {
      return {
        total_watches: 0,
        in_stock: 0,
        out_of_stock: 0,
        unknown_count: 0,
        last_catalog_sync: null,
        last_poll: null,
        last_poll_attempt: null,
        next_poll_seconds: 300,
        active_recipients: 0,
      };
    }

    try {
      // Single aggregate query on catalog_products using idx_catalog_products_site_stock
      const catalogStats = await this.db
        .prepare(
          `SELECT 
             COUNT(*) as total,
             SUM(CASE WHEN in_stock = 1 THEN 1 ELSE 0 END) as in_stock,
             MAX(last_seen) as max_seen
           FROM catalog_products
           WHERE site_name = 'hmt_in'`
        )
        .first<{ total: number; in_stock: number | null; max_seen: string | null }>();

      const activeRecipRow = await this.db
        .prepare("SELECT COUNT(*) as cnt FROM notification_recipients WHERE active = 1")
        .first<{ cnt: number }>();

      const total = catalogStats?.total || 0;
      const inStock = catalogStats?.in_stock || 0;
      const outOfStock = total - inStock;
      const activeRecipients = activeRecipRow?.cnt || 0;
      const lastSync = catalogStats?.max_seen || null;

      const lastSuccessfulState = await this.getSystemState("last_successful_poll");
      const lastAttemptState = await this.getSystemState("last_attempted_poll");

      const lastPoll = lastSuccessfulState || lastSync;
      const lastAttempt = lastAttemptState || lastPoll;

      const lastPollDate = lastPoll ? new Date(lastPoll) : new Date();
      const elapsedSec = Math.floor((Date.now() - lastPollDate.getTime()) / 1000);
      const pollInterval = 300;
      const nextPollSeconds = Math.max(0, pollInterval - (elapsedSec % pollInterval));

      return {
        total_watches: total,
        in_stock: inStock,
        out_of_stock: outOfStock,
        unknown_count: 0,
        last_catalog_sync: lastSync,
        last_poll: lastPoll,
        last_poll_attempt: lastAttempt,
        next_poll_seconds: nextPollSeconds,
        active_recipients: activeRecipients,
      };
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  // RECIPIENT MANAGEMENT
  async getAllRecipients(): Promise<FullRecipient[]> {
    if (isD1QuotaExceeded()) return [];

    try {
      const { results: recipients } = await this.db
        .prepare("SELECT * FROM notification_recipients ORDER BY name ASC")
        .all<NotificationRecipientRow>();

      if (!recipients || recipients.length === 0) return [];

      const prefMap = new Map<number, string>();
      const productMap = new Map<number, number[]>();

      try {
        const { results: allPrefs } = await this.db
          .prepare("SELECT * FROM notification_recipient_preferences")
          .all<NotificationRecipientPreferenceRow>();
        if (allPrefs && allPrefs.length > 0) {
          for (const p of allPrefs) {
            prefMap.set(p.recipient_id, p.mode);
          }
        }
      } catch (e) {
        // Fallback for environments where bulk table query is not mocked
      }

      try {
        const { results: allProducts } = await this.db
          .prepare("SELECT recipient_id, catalog_product_id FROM notification_recipient_products")
          .all<{ recipient_id: number; catalog_product_id: number }>();
        if (allProducts && allProducts.length > 0) {
          for (const prod of allProducts) {
            const existing = productMap.get(prod.recipient_id) || [];
            existing.push(prod.catalog_product_id);
            productMap.set(prod.recipient_id, existing);
          }
        }
      } catch (e) {
        // Fallback for environments where bulk table query is not mocked
      }

      const fullRecipients: FullRecipient[] = [];

      for (const r of recipients) {
        let mode = prefMap.get(r.id);
        if (!mode) {
          const prefRow = await this.db
            .prepare("SELECT mode FROM notification_recipient_preferences WHERE recipient_id = ?")
            .bind(r.id)
            .first<NotificationRecipientPreferenceRow>();
          mode = prefRow?.mode || "all";
        }

        let selectedProductIds = productMap.get(r.id);
        if (selectedProductIds === undefined) {
          if (mode === "selected") {
            const { results: prodRows } = await this.db
              .prepare(
                "SELECT catalog_product_id FROM notification_recipient_products WHERE recipient_id = ?"
              )
              .bind(r.id)
              .all<{ catalog_product_id: number }>();

            selectedProductIds = (prodRows || []).map((p) => p.catalog_product_id);
          } else {
            selectedProductIds = [];
          }
        }

        fullRecipients.push({
          id: r.id,
          name: r.name,
          email: r.email,
          ntfy_topic: r.ntfy_topic,
          email_enabled: Boolean(r.email_enabled),
          ntfy_enabled: Boolean(r.ntfy_enabled),
          active: Boolean(r.active),
          mode: mode as "all" | "selected",
          selected_product_ids: selectedProductIds,
          created_at: r.created_at,
          updated_at: r.updated_at,
        });
      }

      return fullRecipients;
    } catch (err: any) {
      checkD1QuotaError(err);
      throw err;
    }
  }

  async getRecipientById(id: number): Promise<FullRecipient | null> {
    const r = await this.db
      .prepare("SELECT * FROM notification_recipients WHERE id = ?")
      .bind(id)
      .first<NotificationRecipientRow>();

    if (!r) return null;

    const prefRow = await this.db
      .prepare("SELECT mode FROM notification_recipient_preferences WHERE recipient_id = ?")
      .bind(r.id)
      .first<NotificationRecipientPreferenceRow>();

    const mode = prefRow?.mode || "all";

    let selectedProductIds: number[] = [];
    if (mode === "selected") {
      const { results: prodRows } = await this.db
        .prepare(
          "SELECT catalog_product_id FROM notification_recipient_products WHERE recipient_id = ?"
        )
        .bind(r.id)
        .all<{ catalog_product_id: number }>();

      selectedProductIds = (prodRows || []).map((p) => p.catalog_product_id);
    }

    return {
      id: r.id,
      name: r.name,
      email: r.email,
      ntfy_topic: r.ntfy_topic,
      email_enabled: Boolean(r.email_enabled),
      ntfy_enabled: Boolean(r.ntfy_enabled),
      active: Boolean(r.active),
      mode,
      selected_product_ids: selectedProductIds,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  async createRecipient(data: {
    name: string;
    email?: string | null;
    ntfy_topic?: string | null;
    email_enabled?: boolean;
    ntfy_enabled?: boolean;
    active?: boolean;
    mode?: "all" | "selected";
    selected_product_ids?: number[];
  }): Promise<FullRecipient> {
    const name = data.name.trim();
    if (!name) throw new Error("Recipient name is required");

    let email: string | null = null;
    if (data.email && data.email.trim()) {
      email = data.email.trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        throw new Error("Invalid email format");
      }
    }

    let ntfyTopic: string | null = null;
    if (data.ntfy_topic && data.ntfy_topic.trim()) {
      ntfyTopic = data.ntfy_topic.trim();
    }

    const emailEnabled = data.email_enabled ?? (email !== null);
    const ntfyEnabled = data.ntfy_enabled ?? (ntfyTopic !== null);

    if (!emailEnabled && !ntfyEnabled) {
      throw new Error("At least one notification channel (Email or ntfy) must be enabled");
    }

    if (emailEnabled && !email) {
      throw new Error("Email address is required when email channel is enabled");
    }

    if (ntfyEnabled && !ntfyTopic) {
      throw new Error("ntfy topic is required when ntfy channel is enabled");
    }

    if (email) {
      const existingEmail = await this.db
        .prepare("SELECT id FROM notification_recipients WHERE email = ?")
        .bind(email)
        .first();
      if (existingEmail) {
        throw new Error(`Email address ${email} is already registered`);
      }
    }

    const nowIso = new Date().toISOString();
    const active = data.active ?? true;
    const mode = data.mode || "all";

    const res = await this.db
      .prepare(
        `INSERT INTO notification_recipients (name, email, ntfy_topic, email_enabled, ntfy_enabled, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        name,
        email,
        ntfyTopic,
        emailEnabled ? 1 : 0,
        ntfyEnabled ? 1 : 0,
        active ? 1 : 0,
        nowIso,
        nowIso
      )
      .run();

    const recipientId = Number(res.meta.last_row_id);

    await this.db
      .prepare(
        `INSERT INTO notification_recipient_preferences (recipient_id, mode) VALUES (?, ?)`
      )
      .bind(recipientId, mode)
      .run();

    if (mode === "selected" && data.selected_product_ids && data.selected_product_ids.length > 0) {
      const stmts = data.selected_product_ids.map((prodId) =>
        this.db
          .prepare(
            `INSERT OR IGNORE INTO notification_recipient_products (recipient_id, catalog_product_id) VALUES (?, ?)`
          )
          .bind(recipientId, prodId)
      );
      await this.db.batch(stmts);
    }

    const created = await this.getRecipientById(recipientId);
    if (!created) throw new Error("Failed to create recipient");
    return created;
  }

  async updateRecipient(
    id: number,
    data: {
      name?: string;
      email?: string | null;
      ntfy_topic?: string | null;
      email_enabled?: boolean;
      ntfy_enabled?: boolean;
      active?: boolean;
      mode?: "all" | "selected";
      selected_product_ids?: number[];
    }
  ): Promise<FullRecipient> {
    const existing = await this.getRecipientById(id);
    if (!existing) throw new Error("Recipient not found");

    const name = data.name !== undefined ? data.name.trim() : existing.name;
    if (!name) throw new Error("Recipient name cannot be empty");

    let email = existing.email;
    if (data.email !== undefined) {
      if (data.email && data.email.trim()) {
        const normalized = data.email.trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(normalized)) {
          throw new Error("Invalid email format");
        }
        if (normalized !== existing.email) {
          const dup = await this.db
            .prepare("SELECT id FROM notification_recipients WHERE email = ? AND id != ?")
            .bind(normalized, id)
            .first();
          if (dup) throw new Error(`Email address ${normalized} is already used`);
        }
        email = normalized;
      } else {
        email = null;
      }
    }

    let ntfyTopic = existing.ntfy_topic;
    if (data.ntfy_topic !== undefined) {
      ntfyTopic = data.ntfy_topic && data.ntfy_topic.trim() ? data.ntfy_topic.trim() : null;
    }

    const emailEnabled = data.email_enabled !== undefined ? data.email_enabled : existing.email_enabled;
    const ntfyEnabled = data.ntfy_enabled !== undefined ? data.ntfy_enabled : existing.ntfy_enabled;

    if (!emailEnabled && !ntfyEnabled) {
      throw new Error("At least one notification channel (Email or ntfy) must be enabled");
    }
    if (emailEnabled && !email) {
      throw new Error("Email address is required when email channel is enabled");
    }
    if (ntfyEnabled && !ntfyTopic) {
      throw new Error("ntfy topic is required when ntfy channel is enabled");
    }

    const active = data.active !== undefined ? data.active : existing.active;
    const nowIso = new Date().toISOString();

    await this.db
      .prepare(
        `UPDATE notification_recipients
         SET name = ?, email = ?, ntfy_topic = ?, email_enabled = ?, ntfy_enabled = ?, active = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        name,
        email,
        ntfyTopic,
        emailEnabled ? 1 : 0,
        ntfyEnabled ? 1 : 0,
        active ? 1 : 0,
        nowIso,
        id
      )
      .run();

    if (data.mode !== undefined) {
      await this.db
        .prepare(
          `INSERT INTO notification_recipient_preferences (recipient_id, mode) VALUES (?, ?)
           ON CONFLICT(recipient_id) DO UPDATE SET mode = excluded.mode`
        )
        .bind(id, data.mode)
        .run();
    }

    const finalMode = data.mode !== undefined ? data.mode : existing.mode;

    if (finalMode === "all") {
      await this.db
        .prepare("DELETE FROM notification_recipient_products WHERE recipient_id = ?")
        .bind(id)
        .run();
    } else if (data.selected_product_ids !== undefined) {
      await this.db
        .prepare("DELETE FROM notification_recipient_products WHERE recipient_id = ?")
        .bind(id)
        .run();

      if (data.selected_product_ids.length > 0) {
        const stmts = data.selected_product_ids.map((prodId) =>
          this.db
            .prepare(
              `INSERT OR IGNORE INTO notification_recipient_products (recipient_id, catalog_product_id) VALUES (?, ?)`
            )
            .bind(id, prodId)
        );
        await this.db.batch(stmts);
      }
    }

    const updated = await this.getRecipientById(id);
    if (!updated) throw new Error("Failed to retrieve updated recipient");
    return updated;
  }

  async deleteRecipient(id: number): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM notification_recipients WHERE id = ?")
      .bind(id)
      .run();
    return (res.meta.changes || 0) > 0;
  }

  async addRecipientProduct(recipientId: number, catalogProductId: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO notification_recipient_products (recipient_id, catalog_product_id) VALUES (?, ?)`
      )
      .bind(recipientId, catalogProductId)
      .run();
  }

  async removeRecipientProduct(recipientId: number, catalogProductId: number): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM notification_recipient_products WHERE recipient_id = ? AND catalog_product_id = ?`
      )
      .bind(recipientId, catalogProductId)
      .run();
  }

  async setRecipientSelectAll(recipientId: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO notification_recipient_preferences (recipient_id, mode) VALUES (?, 'all')
         ON CONFLICT(recipient_id) DO UPDATE SET mode = 'all'`
      )
      .bind(recipientId)
      .run();

    await this.db
      .prepare("DELETE FROM notification_recipient_products WHERE recipient_id = ?")
      .bind(recipientId)
      .run();
  }

  async setRecipientClearAll(recipientId: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO notification_recipient_preferences (recipient_id, mode) VALUES (?, 'selected')
         ON CONFLICT(recipient_id) DO UPDATE SET mode = 'selected'`
      )
      .bind(recipientId)
      .run();

    await this.db
      .prepare("DELETE FROM notification_recipient_products WHERE recipient_id = ?")
      .bind(recipientId)
      .run();
  }

  async getMatchingRecipientsForEvent(
    catalogProductId: number,
    preloadedRecipients?: FullRecipient[]
  ): Promise<FullRecipient[]> {
    const allRecipients = preloadedRecipients || (await this.getAllRecipients());
    const activeRecipients = allRecipients.filter((r) => r.active);

    return activeRecipients.filter((r) => {
      if (r.mode === "all") return true;
      if (r.mode === "selected") {
        return r.selected_product_ids.includes(catalogProductId);
      }
      return false;
    });
  }
}
