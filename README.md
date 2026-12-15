# HMT Notification System

A reliable, real-time product discovery and stock monitoring platform targeting **HMTWatches.in** (`https://hmtwatches.in/`). Built for Cloudflare Workers, Cloudflare D1, and Vite/React with Resend Email and ntfy Push notifications.

## Production Architecture

- **Sole Storefront Target**: Exclusively monitors `https://hmtwatches.in/`. (All retired secondary sources have been retired from active monitoring).
- **Single-Request Catalog Fetch**: `POST https://hmtwatches.in/filter_products` with `load_more_count=100` returns the whole catalog (~110 products) in one cumulative response every 5 minutes. Products are keyed by the numeric id in their URL (`/product-1257-hmt-kedar-premium-gp-silver`).
- **Fails Loudly, Never Silently**: a scrape that yields zero products, non-JSON, an HTTP error, or many cards with no stock marker is reported as a failure (never as "end of catalog"). `/health` reports `degraded_scraper_failing` and the last error, and after 1 hour of failures every recipient gets a "monitor can't read hmtwatches.in" alert (repeated daily), followed by a recovery message.
- **Weekly Heartbeat**: a low-priority "all systems working" check-in is sent every 7 days. If it stops arriving, the monitor needs attention.
- **Notification Outbox**: events are persisted in `notification_outbox` before delivery and retried every run (up to 12 attempts) until ntfy/Resend accept them.
- **Stock & Change Detection**:
  - `NEW_PRODUCT` (`new_product`): Triggered when a product is newly discovered on HMTWatches.in.
  - `BACK_IN_STOCK` (`back_in_stock`): Triggered when an existing known product transitions from `out_of_stock` -> `in_stock`. Initial discovery does not trigger false restock alerts.
  - `OUT_OF_STOCK` (`out_of_stock`): Tracked state change when in-stock watch sells out.
  - `PRICE_CHANGE` (`price_change`): Tracked state change when price changes.
- **Idempotent Recipient Notifications**:
  - Recipients support `ALL PRODUCTS` or `SELECTED PRODUCTS` preferences.
  - Channels: Resend Email API and ntfy mobile push notifications.
  - Database-backed `notification_logs` table enforces per-recipient delivery idempotency.
- **Cloudflare Native Infrastructure**:
  - Cloudflare Worker (`hmt-watch-monitor`)
  - Cloudflare D1 Database (`hmt-db`)
  - Cloudflare Cron Trigger (`*/5 * * * *`)
  - Vite + React 19 Frontend SPA served via Worker Static Assets

---

## Live Production Deployment

- **Application URL**: `https://hmt-watch-monitor.hmt-notification-system.workers.dev`
- **Health Check API**: `https://hmt-watch-monitor.hmt-notification-system.workers.dev/health`
- **Catalog API**: `https://hmt-watch-monitor.hmt-notification-system.workers.dev/api/catalog`

### Production Health Check Endpoint Output

```json
{
  "status": "healthy",
  "database": "connected",
  "cron_schedule": "*/5 * * * *",
  "total_watches": 665,
  "in_stock": 120,
  "out_of_stock": 545,
  "last_poll": "2026-10-10T14:59:06.386Z",
  "last_poll_attempt": "2026-10-10T14:59:06.346Z",
  "last_catalog_sync": "2026-10-10T14:59:06.386Z",
  "notification_channels": {
    "ntfy": true,
    "resend_email": true,
    "active_recipients": 2
  },
  "timestamp": "2026-10-10T14:59:21.003Z"
}
```

---

## Local Development & Testing

### 1. Cloudflare Worker Development & Testing

```bash
cd cloudflare

# Install dependencies
npm install

# Run Vitest unit tests (parsing against captured live markup, change detection, recipients, watchdog)
npm test

# Run TypeScript type check
npx tsc --noEmit

# Run local Wrangler development server
npx wrangler dev
```

### 2. Frontend Development & Build

```bash
cd frontend

# Install dependencies
npm install

# Build static SPA bundle
npm run build
```

---

## Deployment Instructions

```bash
cd cloudflare

# Verify dry run
npx wrangler deploy --dry-run

# Deploy to Cloudflare Workers
npx wrangler deploy
```

---

## Reliability, Idempotency & D1 Quota Protection

### Confirmed Root Causes & Implemented Fixes

0. **No Notifications Since Nov 2026 (Silent Scraper Failure)**:
   - **Root Cause**: HMTWatches.in changed product links from `product_overview?id=<encrypted>` to `/product-<id>-<slug>` and made `load_more_count` cumulative with 27 cards per page. The card URL regex matched nothing, so every sweep parsed 0 products, treated that as "end of catalog", and `/health` still said `healthy` because the cron itself ran.
   - **Fix**: Parser accepts both URL forms and splits cards on `.bc_p_item`; the catalog is fetched in one request; 0 parsed products is an error; scraper health is tracked separately from cron health and alerts the user. `tests/live_markup.test.ts` runs against a captured copy of the real Dec 2026 response.

1. **Duplicate Emails for the Same Watch**:
   - **Root Cause A (Unverified Stock in Fallback Scraper)**: When pagination sweep reached the catalog end, `HMTInSource.discover` triggered a `/watches` fallback that hardcoded `in_stock = true` for ~30 watches. On subsequent runs from page 1, real card HTML showed `in_stock = false`, causing watches to artificially oscillate between in-stock and out-of-stock every 10-15 minutes.
   - **Fix A**: Removed the artificial fallback; reaching the catalog end cleanly sets `endOfCatalog = true`. Network or fetch failures safely default to `in_stock = false`.
   - **Root Cause B (Flawed Baseline Seeding Check)**: Previously checked `existingCount > 100`, which caused products 101 to 800+ discovered during initial indexing to be falsely tagged as `new_product` and dispatch emails.
   - **Fix B**: Strict catalog seeding enforcement. No emails are ever emitted during initial indexing until the baseline catalog is fully established (`initial_catalog_seeded = true`).
   - **Root Cause C (Dynamic Snapshot IDs in Restock Events)**: `evt_p${productId}_snap_${snapshotId}_back_in_stock` created new event IDs if snapshot rows were re-inserted.
   - **Fix C**: Restock detection requires genuine `out_of_stock` -> `in_stock` transition. All events are logged with database-level uniqueness on `notification_logs(event_id, channel_type, destination, user_id)`.

2. **Cloudflare D1 Quota Exhaustion (5,000,000 Rows/Day Free Tier Limit)**:
   - **Root Cause A (Full-Table Scan on Snapshots)**: Every 2 minutes, `getLatestSnapshotsMap()` executed an unindexed self-join with `GROUP BY product_id` across tens of thousands of historical snapshot rows, reading 10,000-50,000 rows per run (>7.2M rows/day).
   - **Fix A**: Added performance indexes (`idx_snapshots_prod_id`, `idx_notification_logs_lookup_evt`, `idx_catalog_products_site_stock`). Batch query snapshots only when products change.
   - **Root Cause B (N+1 SELECT & UPDATE Queries in Phase 1)**: Executed 300 SELECT queries and 300 UPDATE queries every 2 minutes even when product details were unchanged.
   - **Fix B**: `getCatalogProductsMap()` loads all products in 1 single bulk query into an in-memory Map. `updateCatalogProduct` is executed only if title, price, or stock status actually changed.
   - **Root Cause C (N+1 Queries in Recipient & Log Lookups)**: For every dispatched event, `getAllRecipients` queried preferences and product lists per recipient, and `isNotificationLogged` queried per event, recipient, and channel.
   - **Fix C**: Bulk preloading of recipients (`getAllRecipients`) and batch prefetching of notification logs (`getLoggedNotificationSet`), reducing dispatch queries to 2 batch operations.
   - **Root Cause D (D1 Quota Retry Loop & Misleading Health)**: When quota was exhausted (code 7500), repeated 2-minute crons hammered the D1 API and `/health` crashed or reported misleading states.
   - **Fix D**: In-memory D1 quota circuit breaker pauses cron execution until 00:00 UTC quota reset and `/health` transparently returns `status: "degraded_d1_quota_exceeded"` with reset countdown.

### D1 Read Volume Optimization Impact

| Metric | Before Fix | After Optimization | Reduction |
|--------|------------|-------------------|-----------|
| Snapshots Scan per Poll | ~10,000 - 50,000 rows | 0 - 50 rows | **>99.5%** |
| Catalog Queries per Poll | ~300 SELECT + 300 UPDATE | 1 bulk SELECT + 0-2 UPDATE | **>98%** |
| Recipient Dispatch Queries | ~50 - 150 queries | 2 batch queries | **>95%** |
| Estimated Daily Reads | ~7,000,000+ rows (exhausted) | ~72,000 rows | **<1.5% of Free Quota** |

---

## Configuration & Secrets

Stored via Cloudflare Worker Secrets (`wrangler secret put <NAME>`):

| Secret Name | Description |
|-------------|-------------|
| `RESEND_API_KEY` | Resend Email API Key |
| `RESEND_FROM_EMAIL` | Verified sender email address |
| `NTFY_TOPIC` | Default ntfy topic (optional fallback) |

---

## License

MIT License.

