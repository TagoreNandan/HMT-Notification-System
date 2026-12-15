import { afterEach, describe, expect, it, vi } from "vitest";
import { HMTInSource } from "../src/sources/hmt_in";
import { PollingPipeline } from "../src/polling/pipeline";
import liveFixture from "./fixtures/filter_products_live.json";

// Trimmed copy of a real https://hmtwatches.in/filter_products response (Dec 2026): slug product URLs,
// cumulative load_more_count paging, every card marked "Coming Soon" with a notifyMe() button.
const liveResponse = liveFixture as { status: boolean; html: string };

// The same card as it would look when purchasable: no outofstock block, add_cart instead of notifyMe.
function toInStockCard(html: string, productId: string): string {
  const start = html.indexOf(`product-${productId}-`);
  const cardStart = html.lastIndexOf("bc_p_item", start);
  const cardEnd = html.indexOf("bc_p_item", start);
  const end = cardEnd === -1 ? html.length : cardEnd;
  const card = html
    .slice(cardStart, end)
    .replace(/<div class="outofstock">.*?<\/div>/s, "")
    .replace(`notifyMe(${productId})`, `add_cart(${productId},1)`)
    .replace('data-original-title="Notify Me"', 'data-original-title="Add To Cart"');
  return html.slice(0, cardStart) + card + html.slice(end);
}

describe("HMTWatches.in live markup (Dec 2026)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("parses slug URLs, numeric ids, prices and Coming Soon as out of stock", () => {
    const products = new HMTInSource().parseFilterProductsHtml(liveResponse.html);

    expect(products).toHaveLength(3);
    expect(products[0]).toMatchObject({
      source_product_id: "1257",
      url: "https://hmtwatches.in/product-1257-hmt-kedar-premium-gp-silver",
      title: "HMT Kedar Premium Gp Silver", // card text is truncated ("HMT Kedar Premium .."), so slug is used
      price: 9299,
      in_stock: false,
      stock_known: true,
    });
    expect(products.map((p) => p.source_product_id)).toEqual(["1257", "1256", "1255"]);
    expect(products.every((p) => p.image_url?.startsWith("https://hmtwatches.in/storage/"))).toBe(true);
  });

  it("requests the whole catalog in one cumulative call", async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method || "GET"} ${url} ${init?.body || ""}`);
      return new Response(JSON.stringify(liveResponse), { status: 200 });
    });

    const result = await new HMTInSource().discover();

    expect(result.errorEncountered).toBe(false);
    expect(result.endOfCatalog).toBe(true);
    expect(result.products).toHaveLength(3);
    expect(result.products.every((p) => !p.in_stock)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("POST https://hmtwatches.in/filter_products");
    expect(calls[0]).toContain(`load_more_count=${HMTInSource.LOAD_MORE_COUNT}`);
  });

  it("detects an add-to-cart card as in stock", async () => {
    const html = toInStockCard(liveResponse.html, "1256");
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: true, html }), { status: 200 }));

    const result = await new HMTInSource().discover();
    const inStock = result.products.filter((p) => p.in_stock);

    expect(inStock).toHaveLength(1);
    expect(inStock[0]).toMatchObject({ source_product_id: "1256", stock_known: true });
  });

  it("treats a lone card with no stock marker at all as in stock rather than miss a restock", async () => {
    const html = toInStockCard(liveResponse.html, "1255").replace("add_cart(1255,1)", "openProduct(1255)");
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: true, html }), { status: 200 }));

    const result = await new HMTInSource().discover();
    expect(result.errorEncountered).toBe(false);
    expect(result.products.find((p) => p.source_product_id === "1255")?.in_stock).toBe(true);
    expect(result.products.filter((p) => p.in_stock)).toHaveLength(1);
  });

  it("reports a layout change that strips stock markers from many cards as an error, not a restock storm", async () => {
    const card = liveResponse.html.slice(liveResponse.html.indexOf('<div class="col-lg-4'));
    const unmarked = card
      .replace(/<div class="outofstock">.*?<\/div>/gs, "")
      .replace(/notifyMe\(\d+\)/g, "openProduct()")
      .replace(/Notify Me/g, "View");
    const html = Array.from({ length: 4 }, () => unmarked)
      .join("")
      .replace(/product-(\d+)-/g, () => `product-${Math.floor(Math.random() * 1e6)}-`);
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ status: true, html }), { status: 200 }));

    const result = await new HMTInSource().discover();
    expect(result.errorEncountered).toBe(true);
    expect(result.products).toHaveLength(0);
    expect(result.error).toMatch(/no stock marker/);
  });

  it("reports a markup change as an error instead of 'end of catalog'", async () => {
    const redesigned = liveResponse.html.replace(/bc_p_item/g, "product-tile-v2");
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ status: true, html: redesigned }), { status: 200 })
    );

    const result = await new HMTInSource().discover();
    expect(result.products).toHaveLength(0);
    expect(result.errorEncountered).toBe(true);
    expect(result.endOfCatalog).toBe(false);
    expect(result.error).toMatch(/parsed 0 products/);
  });

  it("reports network failures and non-JSON responses as errors", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED"));
    let result = await new HMTInSource().discover();
    expect(result.errorEncountered).toBe(true);
    expect(result.error).toMatch(/ECONNREFUSED/);

    globalThis.fetch = vi.fn().mockResolvedValue(new Response("<html>Cloudflare challenge</html>", { status: 200 }));
    result = await new HMTInSource().discover();
    expect(result.errorEncountered).toBe(true);
    expect(result.error).toMatch(/non-JSON/);
  });
});

describe("Pipeline watchdog", () => {
  function stateDb(initial: Record<string, string>) {
    const state = new Map(Object.entries(initial));
    const db = {
      state,
      getSystemState: vi.fn(async (k: string) => state.get(k) ?? null),
      setSystemState: vi.fn(async (k: string, v: string) => void state.set(k, v)),
      deleteSystemState: vi.fn(async (k: string) => void state.delete(k)),
      getAllRecipients: vi.fn(async () => [
        { id: 1, name: "Me", email: "me@example.com", ntfy_topic: "my-topic", email_enabled: 1, ntfy_enabled: 1, active: 1 },
      ]),
      getCatalogStatus: vi.fn(async () => ({ in_stock: 0 })),
    };
    return db;
  }

  function pipelineWith(db: any) {
    const pipeline = new PollingPipeline({ DB: {} as any, RESEND_API_KEY: "re_test" });
    (pipeline as any).db = db;
    return pipeline;
  }

  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("alerts once when the site has been unreadable for over an hour, then announces recovery", async () => {
    const sent: string[] = [];
    globalThis.fetch = vi.fn().mockImplementation(async (url: string, init: any) => {
      sent.push(init?.headers?.Title || JSON.parse(init.body).subject);
      return new Response("{}", { status: 200 });
    });
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const db = stateDb({ last_successful_catalog_sync: twoHoursAgo, last_heartbeat_at: new Date().toISOString() });
    const pipeline = pipelineWith(db);

    await pipeline.runWatchdog(false, "parsed 0 products", 0);
    expect(sent).toHaveLength(2); // ntfy + email
    expect(sent[0]).toMatch(/can't read hmtwatches\.in/);

    await pipeline.runWatchdog(false, "parsed 0 products", 0);
    expect(sent).toHaveLength(2); // not repeated within 24h

    await pipeline.runWatchdog(true, null, 110);
    expect(sent).toHaveLength(4);
    expect(sent[2]).toMatch(/again/);
    expect(db.state.has("scraper_alert_sent_at")).toBe(false);
  });

  it("does not alert for a short outage", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const db = stateDb({
      last_successful_catalog_sync: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      last_heartbeat_at: new Date().toISOString(),
    });
    await pipelineWith(db).runWatchdog(false, "HTTP 503", 0);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("sends a weekly heartbeat while healthy", async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    const db = stateDb({ last_heartbeat_at: new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString() });
    await pipelineWith(db).runWatchdog(true, null, 110);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    await pipelineWith(db).runWatchdog(true, null, 110);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("Per-recipient Resend keys", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("sends a recipient's mail with their own key and the sandbox sender, others with the main key", async () => {
    const { sendMail } = await import("../src/notifications/email");
    const calls: Array<{ auth: string; from: string; to: string[] }> = [];
    globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init: any) => {
      const body = JSON.parse(init.body);
      calls.push({ auth: init.headers.Authorization, from: body.from, to: body.to });
      return new Response(JSON.stringify({ id: "ok" }), { status: 200 });
    });
    const env: any = {
      RESEND_API_KEY: "re_main",
      RESEND_FROM_EMAIL: "HMT <alerts@example.com>",
      RESEND_RECIPIENT_KEYS: JSON.stringify({ "Teja@Example.com": "re_teja" }),
    };

    await sendMail(env, { to: "teja@example.com", subject: "s", text: "t" });
    await sendMail(env, { to: "me@example.com", subject: "s", text: "t" });

    expect(calls[0]).toEqual({ auth: "Bearer re_teja", from: "HMT Alert <onboarding@resend.dev>", to: ["teja@example.com"] });
    expect(calls[1]).toEqual({ auth: "Bearer re_main", from: "HMT <alerts@example.com>", to: ["me@example.com"] });
  });
});
