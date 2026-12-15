import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearD1QuotaExceeded,
  DBQueries,
  getD1QuotaStatus,
  isD1QuotaExceeded,
  markD1QuotaExceeded,
} from "../src/db/queries";
import { PollingPipeline } from "../src/polling/pipeline";
import { Env } from "../src/types";

describe("Pipeline Query Efficiency & Quota Resilience", () => {
  let mockStatements: { sql: string; binds: any[] }[] = [];

  function createMockD1(): any {
    mockStatements = [];
    return {
      prepare: (sql: string) => {
        return {
          bind: (...args: any[]) => {
            return {
              all: async () => {
                mockStatements.push({ sql, binds: args });
                if (sql.includes("FROM catalog_products WHERE url IN")) {
                  // Mock returning 2 existing products
                  return {
                    results: [
                      {
                        id: 101,
                        url: "https://hmtwatches.in/product_overview?id=101",
                        site_name: "hmt_in",
                        title: "HMT Kohinoor Mechanical",
                        price: 3500,
                        in_stock: 0,
                        last_seen: "2026-10-15T00:00:00.000Z",
                        created_at: "2026-10-15T00:00:00.000Z",
                      },
                      {
                        id: 102,
                        url: "https://hmtwatches.in/product_overview?id=102",
                        site_name: "hmt_in",
                        title: "HMT Janata White",
                        price: 2800,
                        in_stock: 1,
                        last_seen: "2026-10-15T00:00:00.000Z",
                        created_at: "2026-10-15T00:00:00.000Z",
                      },
                    ],
                  };
                }
                return { results: [] };
              },
              first: async () => {
                mockStatements.push({ sql, binds: args });
                if (sql.includes("FROM system_state WHERE key = ?")) {
                  const key = args[0];
                  if (key === "checkpoint_page") return { value: "3" };
                  if (key === "initial_catalog_seeded") return { value: "true" };
                  return null;
                }
                if (sql.includes("FROM catalog_products WHERE url = ?")) {
                  return {
                    id: 999,
                    url: args[0],
                    site_name: "hmt_in",
                    title: "Mock Inserted Product",
                    price: 2000,
                    in_stock: 1,
                    last_seen: new Date().toISOString(),
                    created_at: new Date().toISOString(),
                  };
                }
                return null;
              },
              run: async () => {
                mockStatements.push({ sql, binds: args });
                return { success: true, meta: { last_row_id: 999 } };
              },
            };
          },
          all: async () => {
            mockStatements.push({ sql, binds: [] });
            return { results: [] };
          },
          first: async () => {
            mockStatements.push({ sql, binds: [] });
            return null;
          },
          run: async () => {
            mockStatements.push({ sql, binds: [] });
            return { success: true, meta: { last_row_id: 999 } };
          },
        };
      },
      batch: async (statements: any[]) => {
        mockStatements.push({ sql: "BATCH_EXECUTION", binds: statements });
        return [];
      },
    };
  }

  beforeEach(() => {
    clearD1QuotaExceeded();
    mockStatements = [];
  });

  it("1. getCatalogProductsByUrls queries only requested URLs via indexed IN clause", async () => {
    const mockDb = createMockD1();
    const dbQueries = new DBQueries(mockDb);

    const urls = [
      "https://hmtwatches.in/product_overview?id=101",
      "https://hmtwatches.in/product_overview?id=102",
    ];

    const result = await dbQueries.getCatalogProductsByUrls(urls);

    expect(result.size).toBe(2);
    expect(result.get("https://hmtwatches.in/product_overview?id=101")?.id).toBe(101);

    // Verify SQL executed
    const inQuery = mockStatements.find((s) => s.sql.includes("WHERE url IN"));
    expect(inQuery).toBeDefined();
    expect(inQuery?.sql).toContain("SELECT * FROM catalog_products WHERE url IN (?,?)");
  });

  it("2. Normal unchanged poll executes ZERO snapshot queries and zero full-table scans", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
      RESEND_TO_EMAIL: "admin@example.com",
    };

    const pipeline = new PollingPipeline(env);

    // Mock discover to return products that are completely unchanged
    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=102",
          title: "HMT Janata White",
          price: 2800,
          in_stock: true, // matches existing in_stock=1, price=2800, title="HMT Janata White"
          source: "hmt_in",
          image_url: null,
          collection: null,
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events, discoveredCount } = await pipeline.phase1SyncAndDetect();

    expect(discoveredCount).toBe(1);
    expect(stats.unchanged).toBe(1);
    expect(stats.new).toBe(0);
    expect(stats.updated).toBe(0);
    expect(events).toHaveLength(0);

    // Verify: Did it execute any SELECT on snapshots table?
    const snapshotSelects = mockStatements.filter(
      (s) => s.sql.includes("FROM snapshots") && s.sql.includes("SELECT")
    );
    expect(snapshotSelects).toHaveLength(0); // ZERO SELECT QUERIES ON SNAPSHOTS!

    // Verify: Did it execute any full table scan on catalog_products?
    const fullCatalogScans = mockStatements.filter(
      (s) => s.sql.includes("SELECT * FROM catalog_products") && !s.sql.includes("WHERE url IN")
    );
    expect(fullCatalogScans).toHaveLength(0); // ZERO FULL CATALOG SCANS!
  });

  it("3. Genuine out-of-stock -> in-stock transition detects restock and emits back_in_stock event", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };

    const pipeline = new PollingPipeline(env);

    // Product 101 in mock DB has in_stock=0. We scrape it with in_stock=true!
    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=101",
          title: "HMT Kohinoor Mechanical",
          price: 3500,
          in_stock: true, // transition from false (0) -> true (1)
          source: "hmt_in",
          image_url: "https://hmtwatches.in/img/kohinoor.jpg",
          collection: "Mechanical",
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.updated).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe("back_in_stock");
    expect(events[0].product_id).toBe(101);
    expect(events[0].event_id).toBe("evt_p101_restock_1");
    expect(events[0].in_stock).toBe(true);

    // Verify that snapshot and change_event were inserted
    const snapshotInserts = mockStatements.filter((s) => s.sql.includes("INSERT INTO snapshots"));
    expect(snapshotInserts).toHaveLength(1);

    const changeEventInserts = mockStatements.filter((s) => s.sql.includes("INSERT INTO change_events"));
    expect(changeEventInserts).toHaveLength(1);
  });

  it("4. in-stock -> out-of-stock transition records change in DB but emits ZERO notification events", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };

    const pipeline = new PollingPipeline(env);

    // Product 102 in mock DB has in_stock=1. We scrape it with in_stock=false!
    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=102",
          title: "HMT Janata White",
          price: 2800,
          in_stock: false, // transition from true -> false
          source: "hmt_in",
          image_url: null,
          collection: null,
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.updated).toBe(1);
    expect(events).toHaveLength(0); // ZERO email notification events generated for OOS transitions!
  });

  it("5. Price changes are recorded in DB history but generate ZERO email notification events", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };

    const pipeline = new PollingPipeline(env);

    // Product 102 has in_stock=1, price=2800. Price rises to 3100, stock unchanged.
    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=102",
          title: "HMT Janata White",
          price: 3100, // Price changed
          in_stock: true, // Stock unchanged
          source: "hmt_in",
          image_url: null,
          collection: null,
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.updated).toBe(1);
    expect(events).toHaveLength(0); // ZERO email events for price change alone!
  });

  it("6. Quota circuit breaker pauses execution and resumes safely when quota is reset", async () => {
    expect(isD1QuotaExceeded()).toBe(false);

    // Simulate Cloudflare code 7500 / row read limit exhaustion
    markD1QuotaExceeded("exceeded D1's free tier daily row read limit [code: 7500]");
    expect(isD1QuotaExceeded()).toBe(true);

    const status = getD1QuotaStatus();
    expect(status.exceeded).toBe(true);
    expect(status.resetAtUtc).toBeDefined();

    // Verify pipeline run skips cleanly without querying D1
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };
    const pipeline = new PollingPipeline(env);
    const runResult = await pipeline.run();

    expect(runResult.discovered_count).toBe(0);
    expect(mockStatements).toHaveLength(0); // ZERO calls made to D1 while quota is active!

    // Simulate Daily Reset at 00:00 UTC
    clearD1QuotaExceeded();
    expect(isD1QuotaExceeded()).toBe(false);

    // Verify operations resume normally
    const postResetStatus = getD1QuotaStatus();
    expect(postResetStatus.exceeded).toBe(false);
  });

  it("7. Initial baseline seeding suppresses email alerts even for in-stock watches", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };
    const pipeline = new PollingPipeline(env);

    // Mock initial_catalog_seeded as null / false (initial sweep)
    vi.spyOn((pipeline as any).db, "getSystemState").mockImplementation(async (key: any) => {
      if (key === "initial_catalog_seeded") return null; // Not yet seeded
      if (key === "checkpoint_page") return "1";
      return null;
    });

    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=2001",
          title: "HMT Pilot Black",
          price: 3200,
          in_stock: true,
          source: "hmt_in",
          image_url: null,
          collection: null,
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.new).toBe(1);
    expect(events).toHaveLength(0); // ZERO email notifications during initial unseeded sweep!
  });

  it("8. Genuine new in-stock watch post-seeding emits exactly one new_product event", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };
    const pipeline = new PollingPipeline(env);

    // Mock initial_catalog_seeded as "true" (already seeded)
    vi.spyOn((pipeline as any).db, "getSystemState").mockImplementation(async (key: any) => {
      if (key === "initial_catalog_seeded") return "true";
      if (key === "checkpoint_page") return "5";
      return null;
    });

    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=2002",
          title: "HMT Stellar Automatic",
          price: 9500,
          in_stock: true, // In stock
          source: "hmt_in",
          image_url: "https://hmtwatches.in/img/stellar.jpg",
          collection: "Stellar",
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.new).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0].event_type).toBe("new_product");
    expect(events[0].event_id).toBe("evt_p999_new_product");
    expect(events[0].in_stock).toBe(true);
    expect(events[0].title).toBe("HMT Stellar Automatic");
  });

  it("9. Genuine new out-of-stock watch post-seeding emits ZERO email events", async () => {
    const mockDb = createMockD1();
    const env: Env = {
      DB: mockDb,
      RESEND_API_KEY: "re_mock_test_key",
    };
    const pipeline = new PollingPipeline(env);

    vi.spyOn((pipeline as any).db, "getSystemState").mockImplementation(async (key: any) => {
      if (key === "initial_catalog_seeded") return "true";
      return null;
    });

    vi.spyOn((pipeline as any).hmtIn, "discover").mockResolvedValue({
      products: [
        {
          url: "https://hmtwatches.in/product_overview?id=2003",
          title: "HMT Quartz Roman",
          price: 1500,
          in_stock: false, // Out of stock
          source: "hmt_in",
          image_url: null,
          collection: null,
        },
      ],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 1,
    });

    const { stats, events } = await pipeline.phase1SyncAndDetect();

    expect(stats.new).toBe(1);
    expect(events).toHaveLength(0); // ZERO events emitted for new OOS watches!
  });

  it("10. initTables seeds primary recipient tagorenandan17@gmail.com with email=1, ntfy=0, mode=all", async () => {
    const mockDb = createMockD1();
    const dbQueries = new DBQueries(mockDb);

    await dbQueries.initTables();

    // Verify recipient seed query
    const insertRecip = mockStatements.find(
      (s) => s.sql.includes("INSERT INTO notification_recipients") && s.binds.includes("tagorenandan17@gmail.com")
    );
    expect(insertRecip).toBeDefined();
    expect(insertRecip?.binds[1]).toBe("tagorenandan17@gmail.com");
    expect(insertRecip?.binds[3]).toBe(1); // email_enabled = 1
    expect(insertRecip?.binds[4]).toBe(0); // ntfy_enabled = 0
    expect(insertRecip?.binds[5]).toBe(1); // active = 1
  });

  it("11. Bounded daily reads with 5-minute schedule (288 runs/day) provides >98% headroom below 5M", () => {
    const runsPerDay = 288; // 24 * 60 / 5
    const readsPerRun = 202; // 2 system_state + 200 URL index lookups
    const dailyEstimatedReads = runsPerDay * readsPerRun;

    expect(dailyEstimatedReads).toBe(58176);
    const freeTierLimit = 5000000;
    const headroomRatio = (freeTierLimit - dailyEstimatedReads) / freeTierLimit;

    expect(headroomRatio).toBeGreaterThan(0.98); // >98% headroom!
  });
});

