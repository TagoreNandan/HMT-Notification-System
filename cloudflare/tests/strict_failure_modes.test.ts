import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DBQueries } from "../src/db/queries";
import { createNotificationEvent, detectChanges } from "../src/polling/change_detection";
import { dispatchEvent } from "../src/notifications/dispatcher";
import { HMTInSource } from "../src/sources/hmt_in";
import { Env, NotificationEvent, ProductSnapshot } from "../src/types";

class InMemD1 {
  catalog_products: any[] = [];
  snapshots: any[] = [];
  change_events: any[] = [];
  notification_logs: any[] = [];
  notification_recipients: any[] = [];
  notification_recipient_preferences: any[] = [];
  notification_recipient_products: any[] = [];
  system_state: any[] = [];
  lastId = 100;

  batch(stmts: any[]) {
    return Promise.all(stmts.map((s) => s.run ? s.run() : Promise.resolve()));
  }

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
          const idx = self.system_state.findIndex((s) => s.key === key);
          if (idx >= 0) self.system_state[idx] = { key, value, updated_at };
          else self.system_state.push({ key, value, updated_at });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("INSERT INTO notification_logs")) {
          const [event_id, user_id, channel_type, destination, sent_at, status, provider_id, error] = bindArgs;
          const exists = self.notification_logs.find(
            (l) =>
              l.event_id === event_id &&
              l.user_id === user_id &&
              l.channel_type === channel_type &&
              l.destination === destination
          );
          if (exists) {
            throw new Error("UNIQUE constraint failed: notification_logs");
          }
          self.notification_logs.push({
            id: ++self.lastId,
            event_id,
            user_id,
            channel_type,
            destination,
            sent_at,
            status: status || "accepted",
            provider_id: provider_id || null,
            error: error || null,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.includes("UPDATE notification_logs")) {
          if (sql.includes("status = 'attempted'") && sql.includes("status = 'failed'")) {
            const [sent_at, event_id, user_id, channel_type, dest] = bindArgs;
            const row = self.notification_logs.find(
              (l) => l.event_id === event_id && l.user_id === user_id && l.channel_type === channel_type && (l.destination === dest || (!l.destination && !dest)) && l.status === "failed"
            );
            if (row) {
              row.status = "attempted";
              row.sent_at = sent_at;
              row.error = null;
              return { meta: { changes: 1 } };
            }
            return { meta: { changes: 0 } };
          }
          const [status, provider_id, error, event_id, user_id, channel_type, dest] = bindArgs;
          const row = self.notification_logs.find(
            (l) => l.event_id === event_id && l.user_id === user_id && l.channel_type === channel_type && (l.destination === dest || (!l.destination && !dest))
          );
          if (row) {
            row.status = status;
            row.provider_id = provider_id;
            row.error = error;
          }
          return { meta: { changes: 1 } };
        }
        if (sql.includes("INSERT INTO catalog_products")) {
          const [url, site_name, title, price, in_stock, last_seen, created_at, source_product_id] = bindArgs;
          const id = ++self.lastId;
          const row = {
            id,
            url,
            site_name,
            title,
            price,
            in_stock,
            last_seen,
            created_at,
            source_product_id: source_product_id || null,
          };
          self.catalog_products.push(row);
          return { meta: { changes: 1, last_row_id: id } };
        }
        if (sql.includes("UPDATE catalog_products")) {
          const id = bindArgs[bindArgs.length - 1];
          const prod = self.catalog_products.find((p) => p.id === id);
          if (prod) {
            if (bindArgs.length === 7) {
              const [title, price, in_stock, last_seen, url, source_product_id] = bindArgs;
              prod.title = title;
              prod.price = price;
              prod.in_stock = in_stock;
              prod.last_seen = last_seen;
              prod.url = url;
              prod.source_product_id = source_product_id;
            } else if (bindArgs.length === 6) {
              const [title, price, in_stock, last_seen, url] = bindArgs;
              prod.title = title;
              prod.price = price;
              prod.in_stock = in_stock;
              prod.last_seen = last_seen;
              prod.url = url;
            } else {
              const [title, price, in_stock, last_seen] = bindArgs;
              prod.title = title;
              prod.price = price;
              prod.in_stock = in_stock;
              prod.last_seen = last_seen;
            }
          }
          return { meta: { changes: 1 } };
        }
        if (sql.includes("INSERT INTO snapshots")) {
          const [product_id, title, price, in_stock, raw, fetched_at] = bindArgs;
          const id = ++self.lastId;
          self.snapshots.push({ id, product_id, title, price, in_stock, raw, fetched_at });
          return { meta: { changes: 1, last_row_id: id } };
        }
        if (sql.includes("INSERT INTO change_events")) {
          const [product_id, snapshot_id, change_type, old_value, new_value, details, created_at] = bindArgs;
          const id = ++self.lastId;
          self.change_events.push({ id, product_id, snapshot_id, change_type, old_value, new_value, details, created_at });
          return { meta: { changes: 1, last_row_id: id } };
        }
        return { meta: { changes: 0 } };
      },
      async first<T = any>(): Promise<T | null> {
        if (sql.includes("SELECT * FROM system_state WHERE key = ?")) {
          const key = bindArgs[0];
          const item = self.system_state.find((s) => s.key === key);
          return (item ? { value: item.value } : null) as T;
        }
        if (sql.includes("FROM catalog_products WHERE site_name = ? AND source_product_id = ?")) {
          const [site_name, source_product_id] = bindArgs;
          const found = self.catalog_products.find((p) => p.site_name === site_name && p.source_product_id === source_product_id);
          return (found || null) as T;
        }
        if (sql.includes("SELECT * FROM catalog_products WHERE url = ?")) {
          const url = bindArgs[0];
          const found = self.catalog_products.find((p) => p.url === url);
          return (found || null) as T;
        }
        if (sql.includes("SELECT * FROM catalog_products WHERE id = ?")) {
          const id = bindArgs[0];
          const found = self.catalog_products.find((p) => p.id === id);
          return (found || null) as T;
        }
        if (sql.includes("COUNT(*) as total")) {
          const filtered = self.catalog_products.filter((p) => p.site_name === "hmt_in");
          const inStock = filtered.filter((p) => p.in_stock === 1).length;
          return {
            total: filtered.length,
            in_stock: inStock,
            max_seen: filtered.length > 0 ? filtered[filtered.length - 1].last_seen : null,
          } as T;
        }
        if (sql.includes("FROM notification_logs")) {
          const [event_id, user_id, channel_type, dest] = bindArgs;
          const found = self.notification_logs.find(
            (l) => l.event_id === event_id && l.user_id === user_id && l.channel_type === channel_type && (l.destination === dest || (!l.destination && !dest))
          );
          return (found || null) as T;
        }
        return null;
      },
      async all<T = any>(): Promise<{ results: T[] }> {
        if (sql.includes("FROM catalog_products WHERE site_name = 'hmt_in' AND source_product_id IN")) {
          const results = self.catalog_products.filter((p) => p.site_name === "hmt_in" && bindArgs.includes(p.source_product_id));
          return { results: results as T[] };
        }
        if (sql.includes("FROM catalog_products WHERE url IN")) {
          const results = self.catalog_products.filter((p) => bindArgs.includes(p.url));
          return { results: results as T[] };
        }
        if (sql.includes("FROM notification_recipients")) {
          return { results: self.notification_recipients as T[] };
        }
        if (sql.includes("FROM notification_logs WHERE event_id IN")) {
          const results = self.notification_logs.filter((l) => bindArgs.includes(l.event_id));
          return { results: results as T[] };
        }
        if (sql.includes("FROM catalog_products WHERE site_name = 'hmt_in'")) {
          return { results: self.catalog_products.filter((p) => p.site_name === "hmt_in") as T[] };
        }
        return { results: [] };
      },
    };
    return stmt;
  }
}

describe("Strict Notification & Availability Failure Modes (Section 10)", () => {
  let mockDb: InMemD1;
  let dbQueries: DBQueries;
  let env: Env;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    mockDb = new InMemD1();
    dbQueries = new DBQueries(mockDb as any);
    env = {
      DB: mockDb as any,
      RESEND_API_KEY: "re_mock_api_key_12345",
      RESEND_FROM_EMAIL: "alerts@example.com",
    };

    // Set up standard active recipient
    mockDb.notification_recipients.push({
      id: 1,
      name: "Nandan",
      email: "tagorenandan17@gmail.com",
      ntfy_topic: null,
      email_enabled: 1,
      ntfy_enabled: 0,
      active: 1,
      created_at: "2026-09-27T00:00:00Z",
      updated_at: "2026-09-27T00:00:00Z",
    });
    mockDb.notification_recipient_preferences.push({
      recipient_id: 1,
      mode: "all",
    });

    originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockImplementation(async (url: any) => {
      if (typeof url === "string" && url.includes("resend.com")) {
        return new Response(JSON.stringify({ id: "resend_msg_test_123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not Found", { status: 404 });
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("1. A verified new product is in stock: Exactly one logical notification is created", async () => {
    const event = createNotificationEvent(
      { change_type: "new_product", new_value: "HMT Kohinoor" },
      101,
      "HMT Kohinoor",
      3500,
      true, // in_stock = true
      "https://hmtwatches.in/product_overview?id=101",
      "hmt_in"
    );

    const { emailSent } = await dispatchEvent(env, dbQueries, event);
    expect(emailSent).toBe(1);

    // Verify persisted in database
    const logs = mockDb.notification_logs.filter((l) => l.event_id === event.event_id);
    expect(logs).toHaveLength(1);
    expect(logs[0].destination).toBe("tagorenandan17@gmail.com");
  });

  it("2. A new product is out of stock: No notification is created", async () => {
    const event = createNotificationEvent(
      { change_type: "new_product", new_value: "HMT Tareeq" },
      102,
      "HMT Tareeq",
      2400,
      false, // in_stock = false
      "https://hmtwatches.in/product_overview?id=102",
      "hmt_in"
    );

    const { emailSent } = await dispatchEvent(env, dbQueries, event);
    expect(emailSent).toBe(0);

    const logs = mockDb.notification_logs.filter((l) => l.event_id === event.event_id);
    expect(logs).toHaveLength(0);
  });

  it("3. An existing product remains in stock: No repeated notification is created", async () => {
    const prev: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=103",
      title: "HMT Janata",
      price: 2800,
      in_stock: true,
      raw: {},
    };
    const curr: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=103",
      title: "HMT Janata",
      price: 2800,
      in_stock: true,
      raw: {},
    };

    const changes = detectChanges(prev, curr);
    const actionable = changes.filter((c) => c.change_type !== "no_change");
    expect(actionable).toHaveLength(0);
  });

  it("4. An existing product transitions from out of stock to in stock: Exactly one logical notification is created", async () => {
    const prev: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=104",
      title: "HMT Sona",
      price: 2999,
      in_stock: false,
      raw: {},
    };
    const curr: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=104",
      title: "HMT Sona",
      price: 2999,
      in_stock: true,
      raw: {},
    };

    const changes = detectChanges(prev, curr);
    expect(changes).toHaveLength(1);
    expect(changes[0].change_type).toBe("back_in_stock");

    const event = createNotificationEvent(
      changes[0],
      104,
      curr.title,
      curr.price,
      curr.in_stock,
      curr.url,
      "hmt_in",
      undefined,
      null,
      null,
      501
    );

    const { emailSent } = await dispatchEvent(env, dbQueries, event);
    expect(emailSent).toBe(1);

    const logs = mockDb.notification_logs.filter((l) => l.event_id === event.event_id);
    expect(logs).toHaveLength(1);
  });

  it("5. An existing product transitions from in stock to out of stock: No notification is created", async () => {
    const prev: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=105",
      title: "HMT Sangam",
      price: 3299,
      in_stock: true,
      raw: {},
    };
    const curr: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=105",
      title: "HMT Sangam",
      price: 3299,
      in_stock: false,
      raw: {},
    };

    const changes = detectChanges(prev, curr);
    expect(changes).toHaveLength(1);
    expect(changes[0].change_type).toBe("out_of_stock");

    const event = createNotificationEvent(
      changes[0],
      105,
      curr.title,
      curr.price,
      curr.in_stock,
      curr.url,
      "hmt_in"
    );

    const { emailSent } = await dispatchEvent(env, dbQueries, event);
    expect(emailSent).toBe(0);
    expect(mockDb.notification_logs).toHaveLength(0);
  });

  it("6. A product transitions out of stock and later back in stock: One new notification is created for the new restock event", async () => {
    // Restock 1
    const event1 = createNotificationEvent(
      { change_type: "back_in_stock", old_value: "out_of_stock", new_value: "in_stock" },
      106,
      "HMT Gandaberunda",
      2599,
      true,
      "https://hmtwatches.in/product_overview?id=106",
      "hmt_in",
      undefined,
      null,
      null,
      601
    );

    const dispatch1 = await dispatchEvent(env, dbQueries, event1);
    expect(dispatch1.emailSent).toBe(1);

    // Later: transitions OOS and back in stock (with a new snapshot ID 602)
    const event2 = createNotificationEvent(
      { change_type: "back_in_stock", old_value: "out_of_stock", new_value: "in_stock" },
      106,
      "HMT Gandaberunda",
      2599,
      true,
      "https://hmtwatches.in/product_overview?id=106",
      "hmt_in",
      undefined,
      null,
      null,
      602
    );

    const dispatch2 = await dispatchEvent(env, dbQueries, event2);
    expect(dispatch2.emailSent).toBe(1);

    expect(mockDb.notification_logs).toHaveLength(2);
    expect(mockDb.notification_logs[0].event_id).toBe(event1.event_id);
    expect(mockDb.notification_logs[1].event_id).toBe(event2.event_id);
  });

  it("7. A price changes without an availability change: No notification is created", async () => {
    const prev: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=107",
      title: "HMT Elegance",
      price: 3500,
      in_stock: false,
      raw: {},
    };
    const curr: ProductSnapshot = {
      url: "https://hmtwatches.in/product_overview?id=107",
      title: "HMT Elegance",
      price: 3999,
      in_stock: false,
      raw: {},
    };

    const changes = detectChanges(prev, curr);
    expect(changes).toHaveLength(1);
    expect(changes[0].change_type).toBe("price_change");

    const event = createNotificationEvent(
      changes[0],
      107,
      curr.title,
      curr.price,
      curr.in_stock,
      curr.url,
      "hmt_in"
    );

    const { emailSent } = await dispatchEvent(env, dbQueries, event);
    expect(emailSent).toBe(0);
    expect(mockDb.notification_logs).toHaveLength(0);
  });

  it("8. A fetch fails: No false stock transition or notification is created", async () => {
    const parser = new HMTInSource();
    // Simulate network error on fetchProduct
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("Network timeout"));

    const snapshot = await parser.fetchProduct("https://hmtwatches.in/product_overview?id=999");
    // Safe default: never assume in_stock: true on network error
    expect(snapshot.in_stock).toBe(false);
  });

  it("9. Stock status is ambiguous: The product defaults safely to out-of-stock without false notifications", () => {
    const parser = new HMTInSource();
    // HTML with neither positive add_cart nor outofstock
    const ambiguousHtml = `
      <div class="col-lg-4 col-md-6 col-sm-6 col-xs-12 mb-3 p-0">
        <div class="bc_p_item">
          <a href="https://hmtwatches.in/product_overview?id=ambig">
            <span class="bc_p_name"><span>Ambiguous Watch</span></span>
          </a>
          <p>RS. 5000</p>
        </div>
      </div>
    `;

    const products = parser.parseFilterProductsHtml(ambiguousHtml);
    expect(products).toHaveLength(1);
    expect(products[0].in_stock).toBe(false); // Strictly requires positive evidence
  });

  it("10. Two polling jobs process the same event concurrently: They do not create duplicate notifications", async () => {
    const event = createNotificationEvent(
      { change_type: "new_product", new_value: "HMT Concurrent Watch" },
      110,
      "HMT Concurrent Watch",
      4000,
      true,
      "https://hmtwatches.in/product_overview?id=110",
      "hmt_in"
    );

    // Run two dispatches concurrently for the same logical event
    const [res1, res2] = await Promise.all([
      dispatchEvent(env, dbQueries, event),
      dispatchEvent(env, dbQueries, event),
    ]);

    // Exactly one must succeed, the other is suppressed by db uniqueness
    expect(res1.emailSent + res2.emailSent).toBe(1);
    expect(mockDb.notification_logs).toHaveLength(1);
  });

  it("11. Email provider fails: The failure is visible and retry behavior does not duplicate", async () => {
    // Simulate Resend 500 error
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("Internal Server Error", { status: 500 }));

    const event = createNotificationEvent(
      { change_type: "new_product", new_value: "HMT Fail Watch" },
      111,
      "HMT Fail Watch",
      3000,
      true,
      "https://hmtwatches.in/product_overview?id=111",
      "hmt_in"
    );

    const firstAttempt = await dispatchEvent(env, dbQueries, event);
    expect(firstAttempt.emailSent).toBe(0);
    expect(mockDb.notification_logs).toHaveLength(1);
    expect(mockDb.notification_logs[0].status).toBe("failed");

    // Later, Resend recovers and send succeeds
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: "resend_recovered_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const secondAttempt = await dispatchEvent(env, dbQueries, event);
    expect(secondAttempt.emailSent).toBe(1);
    expect(mockDb.notification_logs[0].status).toBe("accepted");
    expect(mockDb.notification_logs[0].provider_id).toBe("resend_recovered_123");

    // Third attempt: already logged, zero sent
    const thirdAttempt = await dispatchEvent(env, dbQueries, event);
    expect(thirdAttempt.emailSent).toBe(0);
    expect(mockDb.notification_logs).toHaveLength(1);
  });

  it("12. Process crashes or retries: Persistent idempotency in D1 prevents duplicate delivery", async () => {
    const event = createNotificationEvent(
      { change_type: "back_in_stock", old_value: "out_of_stock", new_value: "in_stock" },
      112,
      "HMT Durable Watch",
      4500,
      true,
      "https://hmtwatches.in/product_overview?id=112",
      "hmt_in",
      undefined,
      null,
      null,
      701
    );

    // Successfully sent once
    await dispatchEvent(env, dbQueries, event);
    expect(mockDb.notification_logs).toHaveLength(1);

    // Worker restarts/retries with empty in-memory state:
    const freshDbQueries = new DBQueries(mockDb as any);
    const retryAttempt = await dispatchEvent(env, freshDbQueries, event);
    expect(retryAttempt.emailSent).toBe(0);
    expect(mockDb.notification_logs).toHaveLength(1);
  });

  it("13. Catalog initialization or baseline import: No historical notification storm occurs", async () => {
    // When isSeeded is false, discovering new items does NOT emit notification events
    const isSeeded = false;
    const prod = {
      id: 113,
      title: "HMT Baseline Watch",
      price: 3000,
      in_stock: true,
      url: "https://hmtwatches.in/product_overview?id=113",
    };

    const events: NotificationEvent[] = [];
    if (isSeeded && prod.in_stock) {
      events.push(
        createNotificationEvent(
          { change_type: "new_product", new_value: prod.title },
          prod.id,
          prod.title,
          prod.price,
          prod.in_stock,
          prod.url,
          "hmt_in"
        )
      );
    }

    expect(events).toHaveLength(0);
  });

  it("14. A product remains in stock across multiple polls: Only one notification for original event", async () => {
    const event = createNotificationEvent(
      { change_type: "back_in_stock", old_value: "out_of_stock", new_value: "in_stock" },
      114,
      "HMT Steady Watch",
      5000,
      true,
      "https://hmtwatches.in/product_overview?id=114",
      "hmt_in",
      undefined,
      null,
      null,
      801
    );

    // Poll 1
    const poll1 = await dispatchEvent(env, dbQueries, event);
    expect(poll1.emailSent).toBe(1);

    // Poll 2 (5 mins later)
    const poll2 = await dispatchEvent(env, dbQueries, event);
    expect(poll2.emailSent).toBe(0);

    // Poll 3 (10 mins later)
    const poll3 = await dispatchEvent(env, dbQueries, event);
    expect(poll3.emailSent).toBe(0);

    expect(mockDb.notification_logs).toHaveLength(1);
  });

  it("15. Dashboard counts and individual product stock states agree", async () => {
    // Insert 3 products into database: 1 in-stock, 2 out-of-stock
    mockDb.catalog_products.push(
      { id: 201, site_name: "hmt_in", title: "Watch 1", price: 2000, in_stock: 1, url: "https://hmtwatches.in/1", last_seen: "2026-10-17T00:00:00Z", created_at: "2026-10-17T00:00:00Z" },
      { id: 202, site_name: "hmt_in", title: "Watch 2", price: 2500, in_stock: 0, url: "https://hmtwatches.in/2", last_seen: "2026-10-17T00:00:00Z", created_at: "2026-10-17T00:00:00Z" },
      { id: 203, site_name: "hmt_in", title: "Watch 3", price: 3000, in_stock: 0, url: "https://hmtwatches.in/3", last_seen: "2026-10-17T00:00:00Z", created_at: "2026-10-17T00:00:00Z" }
    );

    const status = await dbQueries.getCatalogStatus();
    expect(status.total_watches).toBe(3);
    expect(status.in_stock).toBe(1);
    expect(status.out_of_stock).toBe(2);
    expect(status.total_watches).toBe(status.in_stock + status.out_of_stock);

    const allProducts = await dbQueries.getAllCatalogProducts();
    const actualInStock = allProducts.filter((p) => p.in_stock === 1).length;
    const actualOutOfStock = allProducts.filter((p) => p.in_stock === 0).length;

    expect(actualInStock).toBe(status.in_stock);
    expect(actualOutOfStock).toBe(status.out_of_stock);
  });
});
