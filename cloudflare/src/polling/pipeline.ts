import {
  checkD1QuotaError,
  clearD1QuotaExceeded,
  DBQueries,
  getD1QuotaStatus,
  isD1QuotaExceeded,
} from "../db/queries";
import { createNotificationEvent } from "./change_detection";
import { dispatchEvent } from "../notifications/dispatcher";
import { sendSystemAlert } from "../notifications/system";
import { HMTInSource } from "../sources/hmt_in";
import { Env, NotificationEvent, PipelineStats } from "../types";

// Outbox events delivered per run; keeps each cron invocation well inside Workers' subrequest limit.
const MAX_OUTBOX_EVENTS_PER_RUN = 6;
// ~1 hour of 5-minute retries before an undeliverable event is abandoned.
const MAX_OUTBOX_ATTEMPTS = 12;
// Alert the user when the site hasn't been read successfully for this long.
const SCRAPER_ALERT_AFTER_MS = 60 * 60 * 1000;
const SCRAPER_ALERT_REPEAT_MS = 24 * 60 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

function normalizeTitle(title: string | null | undefined): string {
  return (title || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export class PollingPipeline {
  private db: DBQueries;
  private hmtIn: HMTInSource;

  constructor(private env: Env) {
    this.db = new DBQueries(env.DB);
    this.hmtIn = new HMTInSource();
  }

  async run(): Promise<PipelineStats> {
    const startTime = performance.now();
    const nowIso = new Date().toISOString();
    console.log(`=== STARTING POLLING PIPELINE CYCLE [${nowIso}] ===`);

    if (isD1QuotaExceeded()) {
      const quotaStatus = getD1QuotaStatus();
      console.warn(
        `[POLLING PIPELINE SKIPPED] Cloudflare D1 daily row read quota is exhausted (resets at ${quotaStatus.resetAtUtc}). Skipping polling cycle to avoid retry loops.`
      );
      return {
        catalog_sync: { new: 0, updated: 0, unchanged: 0 },
        discovered_count: 0,
        changes_count: 0,
        events_count: 0,
        dispatch_stats: { sent: 0, suppressed: 0, failed: 0 },
        execution_metrics: {
          duration_ms: 0,
          subrequests_count: 0,
          d1_reads_count: 0,
          d1_writes_count: 0,
        },
      };
    }

    await this.db.initTables();
    await this.db.setSystemState("last_attempted_poll", nowIso);

    try {
      const { stats: catalogStats, events, discoveredCount, scrapeOk, scrapeError } =
        await this.phase1SyncAndDetect();

      // Deliver everything still pending in the outbox (this run's events plus earlier failures).
      const pending = await this.db.getPendingOutboxEvents(MAX_OUTBOX_EVENTS_PER_RUN);
      const dispatchStats = await this.phase5DispatchNotifications(pending);

      await this.runWatchdog(scrapeOk, scrapeError, discoveredCount);

      const durationMs = Math.round(performance.now() - startTime);
      await this.db.setSystemState("last_successful_poll", new Date().toISOString());
      clearD1QuotaExceeded(); // Polling completed successfully; recover circuit breaker.

      console.log(
        `=== PIPELINE CYCLE COMPLETE | scrape_ok=${scrapeOk} | Discovered: ${discoveredCount} | Changes: ${catalogStats.new + catalogStats.updated} | Events: ${events.length} | Sent: ${dispatchStats.sent} | Duration: ${durationMs}ms ===`
      );

      return {
        catalog_sync: catalogStats,
        discovered_count: discoveredCount,
        changes_count: catalogStats.new + catalogStats.updated,
        events_count: events.length,
        dispatch_stats: dispatchStats,
        execution_metrics: {
          duration_ms: durationMs,
          subrequests_count: 1,
          d1_reads_count: discoveredCount + 3,
          d1_writes_count: catalogStats.new + catalogStats.updated + 2,
        },
      };
    } catch (err: any) {
      console.error("[POLLING PIPELINE ERROR] Execution failed:", err);
      throw err;
    }
  }

  // Fetch the full catalog, diff it against D1 by stable product id, and emit events for restocks
  // and new in-stock listings. Events are persisted to the outbox before this returns.
  async phase1SyncAndDetect(): Promise<{
    stats: { new: number; updated: number; unchanged: number };
    events: NotificationEvent[];
    discoveredCount: number;
    scrapeOk: boolean;
    scrapeError: string | null;
  }> {
    const stats = { new: 0, updated: 0, unchanged: 0 };
    const events: NotificationEvent[] = [];
    const nowIso = new Date().toISOString();

    const discoveryResult = await this.hmtIn.discover();
    const discoveredProducts = discoveryResult.products;
    const scrapeOk = !discoveryResult.errorEncountered && discoveredProducts.length > 0;
    const scrapeError = scrapeOk
      ? null
      : discoveryResult.error || "HMT catalog returned no products";

    if (!scrapeOk) {
      console.error(`[PHASE 1: SYNC & DETECT] Catalog scrape failed: ${scrapeError}`);
      return { stats, events, discoveredCount: 0, scrapeOk, scrapeError };
    }

    // Seeding status is decided before this run: the very first successful sweep only builds a baseline.
    const isSeeded = (await this.db.getSystemState("initial_catalog_seeded")) === "true";

    const seenKeys = new Set<string>();
    const uniqueDiscovered = discoveredProducts.filter((p) => {
      const key = p.source_product_id && p.source_product_id !== "unknown" ? p.source_product_id : p.url;
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      return true;
    });

    const { bySourceId, byUrl } = await this.db.getCatalogProductsByItems(
      uniqueDiscovered.map((p) => ({ source_product_id: p.source_product_id, url: p.url }))
    );
    const listedIds: number[] = [];

    for (const prod of uniqueDiscovered) {
      try {
        const existing =
          (prod.source_product_id && prod.source_product_id !== "unknown"
            ? bySourceId.get(prod.source_product_id)
            : null) || byUrl.get(prod.url);
        const stockKnown = prod.stock_known !== false;

        if (!existing) {
          const inStock = stockKnown && Boolean(prod.in_stock);
          const inserted = await this.db.insertCatalogProduct(
            prod.url,
            "hmt_in",
            prod.title,
            prod.price ?? null,
            inStock,
            nowIso,
            prod.source_product_id !== "unknown" ? prod.source_product_id : null
          );
          stats.new++;
          listedIds.push(inserted.id);
          if (inserted.source_product_id) bySourceId.set(inserted.source_product_id, inserted);
          byUrl.set(inserted.url, inserted);

          const snapshotId = await this.db.insertSnapshot(
            inserted.id,
            prod.title,
            prod.price ?? null,
            inStock,
            JSON.stringify({ image_url: prod.image_url, source: prod.source }),
            nowIso
          );

          if (isSeeded && inStock) {
            const event = createNotificationEvent(
              {
                change_type: "new_product",
                new_value: prod.title,
                details: { reason: "initial_discovery" },
              },
              inserted.id,
              prod.title,
              prod.price ?? null,
              true,
              prod.url,
              "hmt_in",
              nowIso,
              prod.image_url,
              prod.collection,
              snapshotId
            );
            await this.db.enqueueNotificationEvent(event);
            events.push(event);
            console.log(`[PHASE 1: SYNC & DETECT] NEW_PRODUCT in stock: id=${inserted.id} title="${prod.title}"`);
          } else {
            console.log(
              `[PHASE 1: SYNC & DETECT] Catalog indexed without alert: id=${inserted.id} title="${prod.title}" in_stock=${inStock} isSeeded=${isSeeded}`
            );
          }
          continue;
        }

        listedIds.push(existing.id);
        const prevInStock = Boolean(existing.in_stock);
        // Ambiguous stock signal: keep what we already know rather than guess either way.
        const currInStock = stockKnown ? Boolean(prod.in_stock) : prevInStock;
        const prevPrice = existing.price;
        const currPrice = prod.price !== undefined && prod.price !== null ? prod.price : existing.price;
        const prevTitle = existing.title || "";
        // Listing titles may be truncated or slug-derived; only a materially different name counts as a rename.
        const currTitle = normalizeTitle(prod.title) === normalizeTitle(prevTitle) ? prevTitle : prod.title || prevTitle;
        const prevUrl = existing.url;
        const currUrl = prod.url;

        const isStockChanged = prevInStock !== currInStock;
        const isPriceChanged = prevPrice !== currPrice && prevPrice !== null && currPrice !== null;
        const isTitleChanged = prevTitle !== currTitle;
        const isUrlChanged = prevUrl !== currUrl;

        if (!(isStockChanged || isPriceChanged || isTitleChanged || isUrlChanged)) {
          stats.unchanged++;
          continue;
        }

        const nextRestockCount =
          !prevInStock && currInStock ? (existing.restock_count || 0) + 1 : existing.restock_count;

        await this.db.updateCatalogProduct(
          existing.id,
          currTitle,
          currPrice,
          currInStock,
          nowIso,
          currUrl,
          prod.source_product_id !== "unknown" ? prod.source_product_id : existing.source_product_id,
          nextRestockCount
        );

        const snapshotId = await this.db.insertSnapshot(
          existing.id,
          currTitle,
          currPrice,
          currInStock,
          JSON.stringify({ image_url: prod.image_url, source: prod.source }),
          nowIso
        );

        if (isStockChanged) {
          await this.db.insertChangeEvent(
            existing.id,
            snapshotId,
            currInStock ? "back_in_stock" : "out_of_stock",
            prevInStock ? "in_stock" : "out_of_stock",
            currInStock ? "in_stock" : "out_of_stock",
            JSON.stringify({ reason: "catalog_sync" }),
            nowIso
          );

          if (!prevInStock && currInStock) {
            const restockEvent = createNotificationEvent(
              {
                change_type: "back_in_stock",
                old_value: "out_of_stock",
                new_value: "in_stock",
              },
              existing.id,
              currTitle,
              currPrice,
              true,
              currUrl,
              existing.site_name,
              nowIso,
              prod.image_url,
              prod.collection,
              snapshotId,
              nextRestockCount
            );
            await this.db.enqueueNotificationEvent(restockEvent);
            events.push(restockEvent);
            console.log(
              `[PHASE 1: SYNC & DETECT] BACK_IN_STOCK: id=${existing.id} title="${currTitle}" restock=${nextRestockCount}`
            );
          }
        }

        if (isPriceChanged) {
          await this.db.insertChangeEvent(
            existing.id,
            snapshotId,
            "price_change",
            String(prevPrice),
            String(currPrice),
            JSON.stringify({}),
            nowIso
          );
        }

        if (isTitleChanged) {
          await this.db.insertChangeEvent(
            existing.id,
            snapshotId,
            "title_change",
            prevTitle,
            currTitle,
            JSON.stringify({}),
            nowIso
          );
        }

        existing.restock_count = nextRestockCount;
        existing.title = currTitle;
        existing.price = currPrice;
        existing.in_stock = currInStock ? 1 : 0;
        existing.url = currUrl;
        existing.last_seen = nowIso;
        if (prod.source_product_id !== "unknown") existing.source_product_id = prod.source_product_id;
        stats.updated++;
      } catch (err) {
        console.warn(`Error processing product ${prod.url}:`, err);
      }
    }

    const delisted = await this.db.markUnlistedProductsOutOfStock(listedIds, nowIso);
    if (delisted > 0) {
      console.log(`[PHASE 1: SYNC & DETECT] Marked ${delisted} in-stock product(s) no longer listed as out of stock`);
    }

    if (!isSeeded) {
      await this.db.setSystemState("initial_catalog_seeded", "true");
    }
    await this.db.setSystemState("last_successful_catalog_sync", nowIso);
    await this.db.setSystemState("last_catalog_count", String(uniqueDiscovered.length));

    console.log(
      `[PHASE 1: SYNC & DETECT] Sync complete | New: ${stats.new}, Updated: ${stats.updated}, Unchanged: ${stats.unchanged}, Events: ${events.length}`
    );
    return { stats, events, discoveredCount: uniqueDiscovered.length, scrapeOk, scrapeError };
  }

  // Recipient filtering & delivery. Outcomes are recorded in the outbox so failures retry next run.
  async phase5DispatchNotifications(
    events: NotificationEvent[]
  ): Promise<{ sent: number; suppressed: number; failed: number }> {
    console.log(`[DISPATCH] Dispatching ${events.length} notification event(s)...`);
    const stats = { sent: 0, suppressed: 0, failed: 0 };
    if (events.length === 0) return stats;

    const allRecipients = await this.db.getAllRecipients();
    const loggedSet = await this.db.getLoggedNotificationSet(events.map((e) => e.event_id));

    for (const event of events) {
      try {
        const { ntfySent, emailSent, failed } = await dispatchEvent(
          this.env,
          this.db,
          event,
          allRecipients,
          loggedSet
        );
        if (failed > 0) {
          stats.failed++;
        } else if (ntfySent > 0 || emailSent > 0) {
          stats.sent += ntfySent + emailSent;
        } else {
          stats.suppressed++;
        }
        await this.db.markOutboxResult(
          event.event_id,
          failed === 0,
          failed > 0 ? `${failed} delivery failure(s)` : null,
          MAX_OUTBOX_ATTEMPTS
        );
      } catch (err: any) {
        stats.failed++;
        if (checkD1QuotaError(err)) {
          console.warn("[DISPATCH] D1 quota limit reached during dispatch.");
          break;
        }
        console.error(`[DISPATCH] Error dispatching event ${event.event_id}:`, err);
        await this.db
          .markOutboxResult(event.event_id, false, String(err?.message || err), MAX_OUTBOX_ATTEMPTS)
          .catch(() => undefined);
      }
    }

    console.log(`[DISPATCH] Dispatch complete | Stats:`, stats);
    return stats;
  }

  // Tells the user when the monitor itself is broken (and when it recovers), plus a weekly
  // heartbeat so silence never has to be interpreted as "nothing happened".
  async runWatchdog(scrapeOk: boolean, scrapeError: string | null, catalogCount: number): Promise<void> {
    try {
      const now = Date.now();
      const nowIso = new Date(now).toISOString();
      const appUrl = "https://hmt-watch-monitor.hmt-notification-system.workers.dev";

      if (!scrapeOk) {
        await this.db.setSystemState("last_scrape_error", `${nowIso} ${scrapeError}`);
        let lastOk = await this.db.getSystemState("last_successful_catalog_sync");
        if (!lastOk) {
          // First run after deploy with no history: start the clock now instead of alerting instantly.
          await this.db.setSystemState("last_successful_catalog_sync", nowIso);
          lastOk = nowIso;
        }
        const failingForMs = now - new Date(lastOk).getTime();
        const lastAlert = await this.db.getSystemState("scraper_alert_sent_at");
        const alertDue = !lastAlert || now - new Date(lastAlert).getTime() >= SCRAPER_ALERT_REPEAT_MS;

        if (failingForMs >= SCRAPER_ALERT_AFTER_MS && alertDue) {
          const hours = Math.round(failingForMs / 3600000);
          const delivered = await sendSystemAlert(this.env, await this.db.getAllRecipients(), {
            title: "⚠️ HMT monitor can't read hmtwatches.in",
            body:
              `The HMT stock monitor hasn't been able to read the HMT catalog for about ${hours} hour(s), ` +
              `so restock alerts are NOT working right now.\n\nLast error: ${scrapeError}\n\n` +
              `The site may be down or its page layout may have changed. Status: ${appUrl}/health`,
            priority: "high",
            tags: "warning",
          });
          if (delivered > 0) await this.db.setSystemState("scraper_alert_sent_at", nowIso);
        }
        return;
      }

      if (await this.db.getSystemState("scraper_alert_sent_at")) {
        await sendSystemAlert(this.env, await this.db.getAllRecipients(), {
          title: "✅ HMT monitor is reading hmtwatches.in again",
          body: `The HMT stock monitor recovered and is tracking ${catalogCount} watches again. Restock alerts are back on.`,
          priority: "default",
          tags: "white_check_mark",
        });
        await this.db.deleteSystemState("scraper_alert_sent_at");
      }

      const lastHeartbeat = await this.db.getSystemState("last_heartbeat_at");
      if (!lastHeartbeat || now - new Date(lastHeartbeat).getTime() >= HEARTBEAT_INTERVAL_MS) {
        const status = await this.db.getCatalogStatus();
        const delivered = await sendSystemAlert(this.env, await this.db.getAllRecipients(), {
          title: "⌚ HMT monitor weekly check-in: all systems working",
          body:
            `Still watching hmtwatches.in every 5 minutes.\n` +
            `Tracking ${catalogCount} watches, ${status.in_stock} currently in stock.\n\n` +
            `You'll get an instant alert when a watch is restocked or a new one goes on sale. ` +
            `If you ever stop receiving this weekly check-in, the monitor needs attention: ${appUrl}/health`,
          priority: "low",
          tags: "watch,heartbeat",
        });
        if (delivered > 0) await this.db.setSystemState("last_heartbeat_at", nowIso);
      }
    } catch (err) {
      if (checkD1QuotaError(err)) return;
      console.error("[WATCHDOG] Failed:", err);
    }
  }
}
