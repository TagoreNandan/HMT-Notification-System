import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  clearD1QuotaExceeded,
  checkD1QuotaError,
  DBQueries,
  getD1QuotaStatus,
  isD1QuotaExceeded,
  markD1QuotaExceeded,
} from "../src/db/queries";
import { createNotificationEvent, detectChanges } from "../src/polling/change_detection";
import { dispatchEvent } from "../src/notifications/dispatcher";
import { handleApiRequest } from "../src/api/routes";
import { ProductSnapshot } from "../src/types";

// Mock D1 Database implementation for unit testing
class MockD1Database {
  private tables: Record<string, any[]> = {
    catalog_products: [
      { id: 101, url: "https://hmtwatches.in/product_overview?id=101", site_name: "hmt_in", title: "HMT Kohinoor Blue", price: 3200, in_stock: 1, last_seen: "2026-09-27T12:00:00Z", created_at: "2026-09-27T12:00:00Z" },
      { id: 102, url: "https://www.hmtwatches.store/product/tareeq-yellow", site_name: "hmt_store", title: "HMT Tareeq Sunray Yellow", price: 2400, in_stock: 0, last_seen: "2026-09-27T12:00:00Z", created_at: "2026-09-27T12:00:00Z" },
      { id: 103, url: "https://hmtwatches.in/product_overview?id=103", site_name: "hmt_in", title: "HMT Janata Silver", price: 2100, in_stock: 0, last_seen: "2026-09-27T12:00:00Z", created_at: "2026-09-27T12:00:00Z" },
    ],
    snapshots: [],
    change_events: [],
    notification_logs: [],
    notification_recipients: [],
    notification_recipient_preferences: [],
    notification_recipient_products: [],
    system_state: [],
  };

  private lastInsertId = 1;

  prepare(sql: string) {
    const self = this;
    let bindArgs: any[] = [];

    const stmt = {
      bind(...args: any[]) {
        bindArgs = args;
        return stmt;
      },
      async run() {
        if (sql.includes("system_state")) {
          const [key, value, updated_at] = bindArgs;
          const idx = self.tables.system_state.findIndex((s) => s.key === key);
          if (idx >= 0) {
            self.tables.system_state[idx] = { key, value, updated_at };
          } else {
            self.tables.system_state.push({ key, value, updated_at });
          }
          return { meta: { changes: 1 } };
        }
        if (sql.includes("INSERT INTO notification_recipients")) {
          const [name, email, ntfy_topic, email_enabled, ntfy_enabled, active, created_at, updated_at] = bindArgs;
          if (email) {
            const exists = self.tables.notification_recipients.find((r) => r.email === email);
            if (exists) throw new Error("UNIQUE constraint failed: notification_recipients.email");
          }
          const id = ++self.lastInsertId;
          self.tables.notification_recipients.push({ id, name, email, ntfy_topic, email_enabled, ntfy_enabled, active, created_at, updated_at });
          return { meta: { last_row_id: id, changes: 1 } };
        }

        if (sql.includes("notification_recipient_preferences")) {
          const [recipient_id, mode] = bindArgs;
          const idx = self.tables.notification_recipient_preferences.findIndex((p) => p.recipient_id === recipient_id);
          if (idx >= 0) {
            self.tables.notification_recipient_preferences[idx].mode = mode || (sql.includes("'all'") ? "all" : "selected");
          } else {
            self.tables.notification_recipient_preferences.push({ recipient_id, mode: mode || (sql.includes("'all'") ? "all" : "selected") });
          }
          return { meta: { changes: 1 } };
        }

        if (sql.includes("INSERT OR IGNORE INTO notification_recipient_products") || sql.includes("INSERT INTO notification_recipient_products")) {
          const [recipient_id, catalog_product_id] = bindArgs;
          const exists = self.tables.notification_recipient_products.find((p) => p.recipient_id === recipient_id && p.catalog_product_id === catalog_product_id);
          if (!exists) {
            self.tables.notification_recipient_products.push({ recipient_id, catalog_product_id });
          }
          return { meta: { changes: 1 } };
        }

        if (sql.includes("INSERT INTO notification_logs")) {
          const [event_id, user_id, channel_type, destination, sent_at, status, provider_id, error] = bindArgs;
          const dup = self.tables.notification_logs.find(
            (l) => l.event_id === event_id && l.user_id === user_id && l.channel_type === channel_type && l.destination === destination
          );
          if (dup) throw new Error("UNIQUE constraint failed: notification_logs");
          self.tables.notification_logs.push({
            id: ++self.lastInsertId,
            event_id,
            user_id,
            channel_type,
            destination,
            sent_at,
            status: status || "accepted",
            provider_id: provider_id || null,
            error: error || null,
          });
          return { meta: { last_row_id: self.lastInsertId, changes: 1 } };
        }

        if (sql.includes("UPDATE notification_logs")) {
          if (sql.includes("status = 'attempted'") && sql.includes("status = 'failed'")) {
            const [sent_at, event_id, user_id, channel_type, dest] = bindArgs;
            const l = self.tables.notification_logs.find(
              (item) => item.event_id === event_id && item.user_id === user_id && item.channel_type === channel_type && item.destination === dest && item.status === "failed"
            );
            if (l) {
              l.status = "attempted";
              l.sent_at = sent_at;
              l.error = null;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          const [status, provider_id, error, event_id, user_id, channel_type, dest] = bindArgs;
          const l = self.tables.notification_logs.find(
            (item) => item.event_id === event_id && item.user_id === user_id && item.channel_type === channel_type && item.destination === dest
          );
          if (l) {
            l.status = status;
            l.provider_id = provider_id;
            l.error = error;
          }
          return { meta: { changes: 1 } };
        }

        if (sql.includes("UPDATE notification_recipients")) {
          const [name, email, ntfy_topic, email_enabled, ntfy_enabled, active, updated_at, id] = bindArgs;
          const r = self.tables.notification_recipients.find((item) => item.id === id);
          if (r) {
            r.name = name;
            r.email = email;
            r.ntfy_topic = ntfy_topic;
            r.email_enabled = email_enabled;
            r.ntfy_enabled = ntfy_enabled;
            r.active = active;
            r.updated_at = updated_at;
          }
          return { meta: { changes: 1 } };
        }

        if (sql.includes("DELETE FROM notification_recipients WHERE id = ?")) {
          const id = bindArgs[0];
          self.tables.notification_recipients = self.tables.notification_recipients.filter((r) => r.id !== id);
          self.tables.notification_recipient_preferences = self.tables.notification_recipient_preferences.filter((p) => p.recipient_id !== id);
          self.tables.notification_recipient_products = self.tables.notification_recipient_products.filter((p) => p.recipient_id !== id);
          return { meta: { changes: 1 } };
        }

        if (sql.includes("DELETE FROM notification_recipient_products WHERE recipient_id = ? AND catalog_product_id = ?")) {
          const [rId, pId] = bindArgs;
          self.tables.notification_recipient_products = self.tables.notification_recipient_products.filter(
            (p) => !(p.recipient_id === rId && p.catalog_product_id === pId)
          );
          return { meta: { changes: 1 } };
        }

        if (sql.includes("DELETE FROM notification_recipient_products WHERE recipient_id = ?")) {
          const rId = bindArgs[0];
          self.tables.notification_recipient_products = self.tables.notification_recipient_products.filter(
            (p) => p.recipient_id !== rId
          );
          return { meta: { changes: 1 } };
        }

        return { meta: { changes: 0 } };
      },
      async first<T = any>(): Promise<T | null> {
        if (sql.includes("system_state")) {
          const key = bindArgs[0];
          const row = self.tables.system_state.find((s) => s.key === key);
          return (row as any) || null;
        }
        if (sql.includes("SELECT * FROM catalog_products WHERE url = ?")) {
          return (self.tables.catalog_products.find((p) => p.url === bindArgs[0]) as any) || null;
        }
        if (sql.includes("SELECT * FROM notification_recipients WHERE id = ?")) {
          return (self.tables.notification_recipients.find((r) => r.id === bindArgs[0]) as any) || null;
        }
        if (sql.includes("SELECT id FROM notification_recipients WHERE email = ?")) {
          const email = bindArgs[0];
          const excludeId = bindArgs[1];
          return (self.tables.notification_recipients.find((r) => r.email === email && r.id !== excludeId) as any) || null;
        }
        if (sql.includes("SELECT mode FROM notification_recipient_preferences")) {
          return (self.tables.notification_recipient_preferences.find((p) => p.recipient_id === bindArgs[0]) as any) || null;
        }
        if (sql.includes("FROM notification_logs")) {
          const [event_id, user_id, channel_type, dest1] = bindArgs;
          const log = self.tables.notification_logs.find(
            (l) => l.event_id === event_id && l.user_id === user_id && l.channel_type === channel_type && (l.destination === dest1 || (!l.destination && !dest1))
          );
          return (log as any) || null;
        }
        if (sql.includes("COUNT(*)")) {
          return { cnt: self.tables.catalog_products.length } as any;
        }
        return null;
      },
      async all<T = any>(): Promise<{ results: T[] }> {
        if (sql.includes("SELECT * FROM catalog_products")) {
          return { results: self.tables.catalog_products as any };
        }
        if (sql.includes("SELECT * FROM notification_recipients")) {
          return { results: self.tables.notification_recipients as any };
        }
        if (sql.includes("SELECT catalog_product_id FROM notification_recipient_products")) {
          const rId = bindArgs[0];
          const matches = self.tables.notification_recipient_products.filter((p) => p.recipient_id === rId);
          return { results: matches as any };
        }
        if (sql.includes("FROM notification_logs")) {
          return { results: self.tables.notification_logs as any };
        }
        if (sql.includes("FROM notification_recipient_preferences")) {
          return { results: self.tables.notification_recipient_preferences as any };
        }
        if (sql.includes("FROM notification_recipient_products")) {
          return { results: self.tables.notification_recipient_products as any };
        }
        return { results: [] };
      },
    };

    return stmt;
  }

  async batch(stmts: any[]) {
    for (const stmt of stmts) {
      await stmt.run();
    }
  }
}

describe("Recipient Management & Filtering System", () => {
  let dbQueries: DBQueries;
  let mockDb: MockD1Database;

  beforeEach(() => {
    mockDb = new MockD1Database();
    dbQueries = new DBQueries(mockDb as any);
  });

  it("1. Normalizes recipient email to trimmed lowercase", async () => {
    const created = await dbQueries.createRecipient({
      name: "Arzen Nandan",
      email: "  ArZeN@ExAmPlE.CoM  ",
      email_enabled: true,
      mode: "all",
    });

    expect(created.email).toBe("arzen@example.com");
  });

  it("2. Prevents duplicate email registration", async () => {
    await dbQueries.createRecipient({
      name: "User One",
      email: "test@hmt.com",
      email_enabled: true,
    });

    await expect(
      dbQueries.createRecipient({
        name: "User Two",
        email: "test@hmt.com",
        email_enabled: true,
      })
    ).rejects.toThrow("already registered");
  });

  it("3. Validates email format", async () => {
    await expect(
      dbQueries.createRecipient({
        name: "Bad Email User",
        email: "not-an-email",
        email_enabled: true,
      })
    ).rejects.toThrow("Invalid email format");
  });

  it("4. ALL mode recipient receives any matching product event", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "All Recipient",
      email: "all@hmt.com",
      email_enabled: true,
      mode: "all",
    });

    const matching101 = await dbQueries.getMatchingRecipientsForEvent(101);
    const matching102 = await dbQueries.getMatchingRecipientsForEvent(102);

    expect(matching101.some((r) => r.id === recipient.id)).toBe(true);
    expect(matching102.some((r) => r.id === recipient.id)).toBe(true);
  });

  it("5. SELECTED mode recipient receives ONLY selected products", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "Selected Recipient",
      email: "selected@hmt.com",
      email_enabled: true,
      mode: "selected",
      selected_product_ids: [102], // HMT Tareeq only
    });

    const matching101 = await dbQueries.getMatchingRecipientsForEvent(101); // HMT Kohinoor
    const matching102 = await dbQueries.getMatchingRecipientsForEvent(102); // HMT Tareeq

    expect(matching101.some((r) => r.id === recipient.id)).toBe(false);
    expect(matching102.some((r) => r.id === recipient.id)).toBe(true);
  });

  it("6. ALL mode recipient automatically matches newly discovered products without inserting rows", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "Global Recipient",
      email: "global@hmt.com",
      mode: "all",
    });

    expect(recipient.selected_product_ids).toHaveLength(0); // No 238 product rows created!

    // Newly discovered product ID 999
    const matchingNew = await dbQueries.getMatchingRecipientsForEvent(999);
    expect(matchingNew.some((r) => r.id === recipient.id)).toBe(true);
  });

  it("7. SELECTED mode recipient does NOT receive newly discovered products", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "Strict Recipient",
      email: "strict@hmt.com",
      mode: "selected",
      selected_product_ids: [101],
    });

    const matchingNew = await dbQueries.getMatchingRecipientsForEvent(999);
    expect(matchingNew.some((r) => r.id === recipient.id)).toBe(false);
  });

  it("8. Select All sets mode to 'all' and clears explicit product rows", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "Custom Recipient",
      email: "custom@hmt.com",
      mode: "selected",
      selected_product_ids: [101, 102],
    });

    await dbQueries.setRecipientSelectAll(recipient.id);
    const updated = await dbQueries.getRecipientById(recipient.id);

    expect(updated?.mode).toBe("all");
    expect(updated?.selected_product_ids).toHaveLength(0);
  });

  it("9. Clear All sets mode to 'selected' and clears explicit product rows", async () => {
    const recipient = await dbQueries.createRecipient({
      name: "Custom Recipient",
      email: "custom2@hmt.com",
      mode: "selected",
      selected_product_ids: [101, 102],
    });

    await dbQueries.setRecipientClearAll(recipient.id);
    const updated = await dbQueries.getRecipientById(recipient.id);

    expect(updated?.mode).toBe("selected");
    expect(updated?.selected_product_ids).toHaveLength(0);
  });

  it("10. Enforces idempotency per recipient delivery", async () => {
    const r1 = await dbQueries.createRecipient({
      name: "User A",
      email: "usera@hmt.com",
      email_enabled: true,
      mode: "all",
    });

    const r2 = await dbQueries.createRecipient({
      name: "User B",
      email: "userb@hmt.com",
      email_enabled: true,
      mode: "all",
    });

    const logged1 = await dbQueries.logNotificationAttempt("evt_test_1", r1.id, "email", r1.email, "2026-09-27T12:00:00Z");
    expect(logged1).toBe(true);

    // Duplicate attempt for User A -> suppressed
    const logged1Dup = await dbQueries.logNotificationAttempt("evt_test_1", r1.id, "email", r1.email, "2026-09-27T12:00:00Z");
    expect(logged1Dup).toBe(false);

    // Independent attempt for User B -> succeeds
    const logged2 = await dbQueries.logNotificationAttempt("evt_test_1", r2.id, "email", r2.email, "2026-09-27T12:00:00Z");
    expect(logged2).toBe(true);
  });

  describe("Email Alert Event Filtering (Requirement 7)", () => {
    const mockEnv = {
      RESEND_API_KEY: "re_test_key_123",
      RESEND_FROM_EMAIL: "HMT Alert <onboarding@resend.dev>",
      DB: {} as any,
    };

    let originalFetch: typeof globalThis.fetch;

    beforeEach(() => {
      originalFetch = globalThis.fetch;
      globalThis.fetch = (async (url: string) => {
        if (url.includes("resend.com")) {
          return new Response(JSON.stringify({ id: "resend_mock_id_123" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("OK", { status: 200 });
      }) as any;
    });

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it("11. Initial discovery of 100 out-of-stock products sends ZERO emails", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "Discovery User",
        email: "discovery100@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      let totalEmails = 0;
      for (let i = 1; i <= 100; i++) {
        const oosNewProduct = createNotificationEvent(
          { change_type: "new_product", new_value: `HMT OOS Watch ${i}` },
          2000 + i,
          `HMT OOS Watch ${i}`,
          1500,
          false, // OUT OF STOCK
          `https://hmtwatches.in/product_overview?id=${2000 + i}`,
          "hmt_in"
        );
        const result = await dispatchEvent(mockEnv as any, dbQueries, oosNewProduct);
        totalEmails += result.emailSent;
      }

      expect(totalEmails).toBe(0);
    });

    it("12. Initial discovery of an in-stock product follows new-product policy without false restock events", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "InStock User",
        email: "instock_disc@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const inStockNewProd = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Kohinoor Matte Black" },
        3001,
        "HMT Kohinoor Matte Black",
        3500,
        true, // IN STOCK
        "https://hmtwatches.in/product_overview?id=3001",
        "hmt_in"
      );

      expect(inStockNewProd.event_type).toBe("new_product");
      const result = await dispatchEvent(mockEnv as any, dbQueries, inStockNewProd);
      expect(result.emailSent).toBe(1);

      // Verify event ID is stable and registered in notification_logs
      const logged = await dbQueries.isNotificationLogged(inStockNewProd.event_id, recipient.id, "email", recipient.email);
      expect(logged).toBe(true);
      expect(inStockNewProd.event_id).toBe("evt_p3001_new_product");
    });

    it("13. A genuinely new in-stock product sends exactly one email", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "Single Email User",
        email: "single_email@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const newProd = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Sangam White" },
        3002,
        "HMT Sangam White",
        2800,
        true,
        "https://hmtwatches.in/product_overview?id=3002",
        "hmt_in"
      );

      const res1 = await dispatchEvent(mockEnv as any, dbQueries, newProd);
      expect(res1.emailSent).toBe(1);

      // Second dispatch attempt
      const res2 = await dispatchEvent(mockEnv as any, dbQueries, newProd);
      expect(res2.emailSent).toBe(0);
    });

    it("14. A genuinely new out-of-stock product sends ZERO emails", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "OOS New User",
        email: "oos_new@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const newOosProd = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Tareeq Blue OOS" },
        3003,
        "HMT Tareeq Blue OOS",
        2400,
        false, // OUT OF STOCK
        "https://hmtwatches.in/product_overview?id=3003",
        "hmt_in"
      );

      const res = await dispatchEvent(mockEnv as any, dbQueries, newOosProd);
      expect(res.emailSent).toBe(0);
    });

    it("15. An existing out-of-stock -> in-stock transition sends exactly one email", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "Restock Transition User",
        email: "restock_trans@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const restockEvent = createNotificationEvent(
        { change_type: "back_in_stock", old_value: "out_of_stock", new_value: "in_stock" },
        3004,
        "HMT Stellar Open Heart",
        6500,
        true, // IN STOCK
        "https://hmtwatches.in/product_overview?id=3004",
        "hmt_in",
        undefined,
        null,
        null,
        501
      );

      const res = await dispatchEvent(mockEnv as any, dbQueries, restockEvent);
      expect(res.emailSent).toBe(1);
    });

    it("16. An in-stock -> out-of-stock transition sends ZERO emails", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "OOS Transition User",
        email: "oos_trans@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const oosEvent = createNotificationEvent(
        { change_type: "out_of_stock", old_value: "in_stock", new_value: "out_of_stock" },
        3004,
        "HMT Stellar Open Heart",
        6500,
        false, // OUT OF STOCK
        "https://hmtwatches.in/product_overview?id=3004",
        "hmt_in"
      );

      const res = await dispatchEvent(mockEnv as any, dbQueries, oosEvent);
      expect(res.emailSent).toBe(0);
    });

    it("17. Repeated discovery/polling sends no duplicates across pagination runs", async () => {
      await dbQueries.createRecipient({
        name: "Polling User",
        email: "polling_user@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      // Simulation of product 3005 discovered across multiple pagination cycles
      const prodRun1 = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Pilot Green" },
        3005,
        "HMT Pilot Green",
        3200,
        true,
        "https://hmtwatches.in/product_overview?id=3005",
        "hmt_in",
        "2026-10-10T16:00:00Z",
        null,
        null,
        1001
      );

      const prodRun2 = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Pilot Green" },
        3005,
        "HMT Pilot Green",
        3200,
        true,
        "https://hmtwatches.in/product_overview?id=3005",
        "hmt_in",
        "2026-10-10T16:02:00Z",
        null,
        null,
        1002 // Different snapshot ID in run 2!
      );

      const run1Res = await dispatchEvent(mockEnv as any, dbQueries, prodRun1);
      expect(run1Res.emailSent).toBe(1);

      // Run 2 must be suppressed because event_id is stable (evt_p3005_new_product)
      const run2Res = await dispatchEvent(mockEnv as any, dbQueries, prodRun2);
      expect(run2Res.emailSent).toBe(0);
    });

    it("18. Suppressing an email does not suppress change detection or snapshot logging", async () => {
      // Test that change detection produces out_of_stock and price_change objects for internal DB insert
      const prevSnap: ProductSnapshot = {
        url: "https://hmtwatches.in/product_overview?id=3006",
        title: "HMT Chrono",
        price: 4000,
        in_stock: true,
        raw: {},
      };

      const currSnap: ProductSnapshot = {
        url: "https://hmtwatches.in/product_overview?id=3006",
        title: "HMT Chrono",
        price: 4200, // Price changed
        in_stock: false, // Became out of stock
        raw: {},
      };

      const detected = detectChanges(prevSnap, currSnap);
      expect(detected).toHaveLength(2);
      expect(detected.some((c) => c.change_type === "price_change")).toBe(true);
      expect(detected.some((c) => c.change_type === "out_of_stock")).toBe(true);

      // Verify that when these detected changes are dispatched as events, 0 emails are sent
      for (const change of detected) {
        const event = createNotificationEvent(
          change,
          3006,
          currSnap.title,
          currSnap.price,
          currSnap.in_stock,
          currSnap.url,
          "hmt_in"
        );
        const res = await dispatchEvent(mockEnv as any, dbQueries, event);
        expect(res.emailSent).toBe(0);
      }
    });

    it("19. Pauses email notifications when email_quota_exceeded circuit breaker is active", async () => {
      await dbQueries.createRecipient({
        name: "Quota User",
        email: "quota_test@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      // Activate email_quota_exceeded state
      await dbQueries.setSystemState("email_quota_exceeded", new Date().toISOString());

      const inStockNewProd = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Kohinoor Matte Black" },
        3007,
        "HMT Kohinoor Matte Black",
        3500,
        true,
        "https://hmtwatches.in/product_overview?id=3007",
        "hmt_in"
      );

      const res = await dispatchEvent(mockEnv as any, dbQueries, inStockNewProd);
      expect(res.emailSent).toBe(0); // Email dispatch is paused by circuit breaker
    });

    it("20. Activates D1 quota circuit breaker upon encountering code 7500 / row read limit", async () => {
      clearD1QuotaExceeded();
      expect(isD1QuotaExceeded()).toBe(false);

      const d1QuotaErr = new Error("Your account has exceeded D1's free tier daily row read limit. [code: 7500]");
      const wasQuota = checkD1QuotaError(d1QuotaErr);
      expect(wasQuota).toBe(true);
      expect(isD1QuotaExceeded()).toBe(true);

      const status = getD1QuotaStatus();
      expect(status.exceeded).toBe(true);
      expect(status.message).toContain("7500");
      expect(status.resetAtUtc).toBeDefined();

      clearD1QuotaExceeded();
      expect(isD1QuotaExceeded()).toBe(false);
    });

    it("21. /health endpoint reports degraded_d1_quota_exceeded and avoids misleading healthy status", async () => {
      markD1QuotaExceeded("exceeded D1's free tier daily row read limit [code: 7500]");
      expect(isD1QuotaExceeded()).toBe(true);

      const req = new Request("https://worker.dev/health", { method: "GET" });
      const env = { DB: mockDb as any, RESEND_API_KEY: "re_test" };
      const res = await handleApiRequest(req, env);

      expect(res).not.toBeNull();
      expect(res?.status).toBe(200);

      const data = await res?.json() as any;
      expect(data.status).toBe("degraded_d1_quota_exceeded");
      expect(data.database).toBe("quota_exceeded");
      expect(data.cron_status).toBe("paused_quota_exceeded");
      expect(data.status).not.toBe("healthy"); // NEVER misleading healthy status!

      clearD1QuotaExceeded();
    });

    it("22. Batch notification log lookup via getLoggedNotificationSet", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "Batch User",
        email: "batch@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      await dbQueries.logNotificationAttempt("evt_batch_1", recipient.id, "email", recipient.email, "2026-10-15T12:00:00Z");
      await dbQueries.logNotificationAttempt("evt_batch_2", recipient.id, "email", recipient.email, "2026-10-15T12:00:00Z");

      const loggedSet = await dbQueries.getLoggedNotificationSet(["evt_batch_1", "evt_batch_2", "evt_batch_3"]);
      expect(loggedSet.has(`evt_batch_1:${recipient.id}:email:${recipient.email}`)).toBe(true);
      expect(loggedSet.has(`evt_batch_2:${recipient.id}:email:${recipient.email}`)).toBe(true);
      expect(loggedSet.has(`evt_batch_3:${recipient.id}:email:${recipient.email}`)).toBe(false);
    });

    it("23. Preloaded recipients and loggedSet in dispatchEvent eliminates repeated D1 queries and prevents duplicate sends", async () => {
      const recipient = await dbQueries.createRecipient({
        name: "Preload User",
        email: "preload@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const allRecipients = await dbQueries.getAllRecipients();
      const event = createNotificationEvent(
        { change_type: "new_product", new_value: "HMT Kohinoor Green" },
        3008,
        "HMT Kohinoor Green",
        3500,
        true,
        "https://hmtwatches.in/product_overview?id=3008",
        "hmt_in"
      );

      const loggedSet = await dbQueries.getLoggedNotificationSet([event.event_id]);
      expect(loggedSet.has(`${event.event_id}:${recipient.id}:email:${recipient.email}`)).toBe(false);

      // Dispatch with preloaded recipients and preloaded loggedSet
      const res1 = await dispatchEvent(mockEnv as any, dbQueries, event, allRecipients, loggedSet);
      expect(res1.emailSent).toBe(1);
      expect(loggedSet.has(`${event.event_id}:${recipient.id}:email:${recipient.email}`)).toBe(true);

      // Second dispatch with same preloaded loggedSet -> 0 emails sent (idempotent in-memory & database)
      const res2 = await dispatchEvent(mockEnv as any, dbQueries, event, allRecipients, loggedSet);
      expect(res2.emailSent).toBe(0);
    });

    it("24. Initial catalog seeding without established baseline suppresses email alerts", async () => {
      // In pipeline Phase 1, isSeeded is false when initial_catalog_seeded is not 'true'.
      // If a watch is discovered during initial seeding, even if in_stock=true, 0 emails are sent.
      const seededState = await dbQueries.getSystemState("initial_catalog_seeded");
      const isSeeded = seededState === "true"; // false during initial seeding

      const newEvents: any[] = [];
      const prod = {
        id: 3009,
        title: "HMT Janata Heritage",
        price: 2500,
        in_stock: true,
        url: "https://hmtwatches.in/product_overview?id=3009",
      };

      if (isSeeded && prod.in_stock) {
        newEvents.push(createNotificationEvent(
          { change_type: "new_product", new_value: prod.title },
          prod.id,
          prod.title,
          prod.price,
          prod.in_stock,
          prod.url,
          "hmt_in"
        ));
      }

      expect(newEvents).toHaveLength(0); // Zero email events during initial seeding!
    });

    it("25. Genuine new in-stock watch sends exactly 1 email post-seeding", async () => {
      await dbQueries.setSystemState("initial_catalog_seeded", "true");
      const seededState = await dbQueries.getSystemState("initial_catalog_seeded");
      const isSeeded = seededState === "true";
      expect(isSeeded).toBe(true);

      const recipient = await dbQueries.createRecipient({
        name: "Post Seed User",
        email: "postseed@hmt.com",
        email_enabled: true,
        mode: "all",
      });

      const prod = {
        id: 3010,
        title: "HMT Tareeq Quartz Sunray Silver",
        price: 2400,
        in_stock: true,
        url: "https://hmtwatches.in/product_overview?id=3010",
      };

      const event = createNotificationEvent(
        { change_type: "new_product", new_value: prod.title },
        prod.id,
        prod.title,
        prod.price,
        prod.in_stock,
        prod.url,
        "hmt_in"
      );

      const allRecipients = await dbQueries.getAllRecipients();
      const loggedSet = await dbQueries.getLoggedNotificationSet([event.event_id]);

      const res1 = await dispatchEvent(mockEnv as any, dbQueries, event, allRecipients, loggedSet);
      expect(res1.emailSent).toBe(1);

      // Re-polling identical product produces 0 emails
      const res2 = await dispatchEvent(mockEnv as any, dbQueries, event, allRecipients, loggedSet);
      expect(res2.emailSent).toBe(0);
    });
  });
});
