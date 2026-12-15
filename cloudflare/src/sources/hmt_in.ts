import { DiscoveredProduct, ProductSnapshot } from "../types";

export interface DiscoveryResult {
  products: DiscoveredProduct[];
  endOfCatalog: boolean;
  rateLimited: boolean;
  errorEncountered: boolean;
  pagesFetched: number;
  error?: string;
}

export class HMTInSource {
  static BASE_URL = "https://hmtwatches.in";
  static HEADERS = {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    "X-Requested-With": "XMLHttpRequest",
  };

  // filter_products is cumulative: load_more_count=N returns the first ~27*N products.
  // 100 covers ~2700 products (the live catalog is ~110), so one request returns everything.
  static LOAD_MORE_COUNT = 100;
  static FETCH_TIMEOUT_MS = 20000;
  // Cards with neither an out-of-stock marker nor an add-to-cart action are treated as purchasable
  // (missing a restock is worse than one extra alert) unless they are this share of the catalog,
  // which means the card layout changed and the scrape is reported as broken instead.
  static MAX_AMBIGUOUS_SHARE = 0.25;

  /**
   * Fetches the whole HMTWatches.in catalog from the filter_products endpoint in one request.
   * Any outcome that yields zero products is reported as an error (the real catalog is never empty),
   * so a site redesign surfaces as a scraper failure instead of a silent "end of catalog".
   */
  async discover(_maxPages = 1, _startPage = 1): Promise<DiscoveryResult> {
    const result: DiscoveryResult = {
      products: [],
      endOfCatalog: false,
      rateLimited: false,
      errorEncountered: false,
      pagesFetched: 0,
    };

    let html: string;
    try {
      const formData = new URLSearchParams();
      formData.append("load_more_count", String(HMTInSource.LOAD_MORE_COUNT));
      formData.append("menu_val", "");
      formData.append("gender_type", "");

      const res = await fetch(`${HMTInSource.BASE_URL}/filter_products`, {
        method: "POST",
        headers: {
          ...HMTInSource.HEADERS,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: formData.toString(),
        signal: AbortSignal.timeout(HMTInSource.FETCH_TIMEOUT_MS),
      });

      if (res.status === 429) {
        result.rateLimited = true;
        result.errorEncountered = true;
        result.error = "HMT catalog rate limited (HTTP 429)";
        return result;
      }
      if (res.status !== 200) {
        result.errorEncountered = true;
        result.error = `HMT catalog returned HTTP ${res.status}`;
        return result;
      }

      const body = await res.text();
      try {
        html = ((JSON.parse(body) as { html?: string }).html || "").toString();
      } catch {
        result.errorEncountered = true;
        result.error = `HMT catalog returned non-JSON response: ${body.slice(0, 120)}`;
        return result;
      }
    } catch (err: any) {
      result.errorEncountered = true;
      result.error = `HMT catalog fetch failed: ${err?.message || String(err)}`;
      return result;
    }

    result.pagesFetched = 1;
    const parsed = this.parseFilterProductsHtml(html);
    const seen = new Set<string>();
    for (const prod of parsed) {
      if (seen.has(prod.source_product_id)) continue;
      seen.add(prod.source_product_id);
      result.products.push(prod);
    }

    if (result.products.length === 0) {
      result.errorEncountered = true;
      result.error = html.includes("No Product Found")
        ? "HMT catalog returned 'No Product Found'"
        : `HMT catalog parsed 0 products from ${html.length} bytes of HTML (site markup probably changed)`;
      return result;
    }

    if (/loadMoreBtnData/.test(html)) {
      console.warn(
        `[HMTInSource] Catalog still shows a 'load more' button after ${result.products.length} products; raise LOAD_MORE_COUNT.`
      );
    }

    const ambiguous = result.products.filter((p) => p.stock_known === false);
    if (ambiguous.length > Math.max(3, result.products.length * HMTInSource.MAX_AMBIGUOUS_SHARE)) {
      result.products = [];
      result.errorEncountered = true;
      result.error =
        `${ambiguous.length} product cards show no stock marker (expected "Coming Soon"/notifyMe or add_cart); ` +
        `site markup probably changed`;
      return result;
    }
    for (const prod of ambiguous) {
      console.warn(`[HMTInSource] Card for ${prod.source_product_id} "${prod.title}" has no out-of-stock marker; treating as in stock`);
      prod.in_stock = true;
      prod.stock_known = true;
    }

    result.endOfCatalog = true;
    console.log(
      `[HMTInSource] Catalog fetched: ${result.products.length} products, ${result.products.filter((p) => p.in_stock).length} in stock`
    );
    return result;
  }

  /**
   * Parses the HTML snippet returned by the filter_products POST endpoint.
   */
  parseFilterProductsHtml(html: string): DiscoveredProduct[] {
    const products: DiscoveredProduct[] = [];
    // Each product card is a .bc_p_item block; splitting on it is less brittle than the grid column classes.
    const cardBlocks = html.split(/<div\s+class=["']bc_p_item["']/i);

    for (let i = 1; i < cardBlocks.length; i++) {
      const card = cardBlocks[i];

      // 1. Canonical URL: current slug form (/product-1257-hmt-kedar...) or legacy product_overview?id=
      const urlMatch =
        card.match(/href\s*=\s*["']((?:https?:\/\/[^"']*hmtwatches\.in)?\/?product-\d+[^"'\s]*)["']/i) ||
        card.match(/href\s*=\s*["']([^"']*product_overview\?id=[^"']+)["']/i);
      if (!urlMatch) continue;

      const rawUrl = urlMatch[1].replace(/\\/g, "");
      const fullUrl = rawUrl.startsWith("http")
        ? rawUrl
        : `${HMTInSource.BASE_URL}/${rawUrl.replace(/^\//, "")}`;

      // 2. Stable numeric product ID: from the slug URL, else from the card's JS actions
      let sourceProductId = "unknown";
      const idMatch =
        fullUrl.match(/\/product-(\d+)/) ||
        card.match(/notifyMe\((\d+)\)/) ||
        card.match(/add_cart\((\d+)/) ||
        card.match(/getCompareProduct\((\d+)\)/) ||
        card.match(/getProductDetails\((\d+)\)/);
      if (idMatch) {
        sourceProductId = idMatch[1];
      } else {
        const urlIdMatch = fullUrl.match(/id=([^&]+)/);
        if (urlIdMatch) sourceProductId = urlIdMatch[1];
      }

      // 3. Image URL
      let imageUrl: string | null = null;
      const imgMatch = card.match(/<img\s+[^>]*src\s*=\s*["']([^"']+)["']/i);
      if (imgMatch) {
        const rawImg = imgMatch[1].replace(/\\/g, "");
        imageUrl = rawImg.startsWith("http")
          ? rawImg
          : `${HMTInSource.BASE_URL}/${rawImg.replace(/^\//, "")}`;
      }

      // 4. Title (cards truncate long names with "..", so fall back to the URL slug)
      let title = "HMT Watch";
      const titleMatch = card.match(/class=["']bc_p_name["'][^>]*>\s*<span>\s*(.*?)\s*<\/span>/is) ||
                         card.match(/class=["']bc_p_name["'][^>]*>(.*?)<\/a>/is);
      if (titleMatch) {
        const rawTitle = titleMatch[1].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
        if (rawTitle) title = rawTitle;
      }
      if (/(\.\.|…)$/.test(title) || title === "HMT Watch") {
        title = this.titleFromSlug(fullUrl) || title;
      }

      // 5. Price
      let price: number | null = null;
      const priceMatch = card.match(/<p>\s*RS\.\s*([\d\.,]+)\s*<\/p>/i) ||
                         card.match(/(?:RS\.|₹)\s*([\d\.,]+)/i);
      if (priceMatch) {
        const num = parseFloat(priceMatch[1].replace(/,/g, ""));
        if (!isNaN(num)) price = num;
      }

      // 6. Stock: explicit out-of-stock markers or an add-to-cart action decide; discover() handles the rest
      const hasOutOfStockMarker =
        /class=["'][^"']*outofstock[^"']*["']/i.test(card) ||
        /Out\s+of\s+Stock/i.test(card) ||
        /Coming\s+Soon/i.test(card) ||
        /Sold\s+Out/i.test(card) ||
        /notifyMe\(/i.test(card) ||
        /Notify\s+Me/i.test(card);
      const hasAddCartAction = /add_cart\(/i.test(card) || /Add\s+To\s+Cart/i.test(card) || /Buy\s+Now/i.test(card);

      let inStock = false;
      let stockKnown = true;
      if (hasOutOfStockMarker) {
        inStock = false;
      } else if (hasAddCartAction) {
        inStock = true;
      } else {
        // No signal either way; discover() decides based on how many cards look like this.
        stockKnown = false;
      }

      products.push({
        source: "hmt_in",
        source_product_id: sourceProductId,
        title: title,
        normalized_title: title.toLowerCase(),
        url: fullUrl,
        collection: "HMT Collection",
        image_url: imageUrl,
        price: price,
        in_stock: inStock,
        stock_known: stockKnown,
      });
    }

    return products;
  }

  titleFromSlug(url: string): string | null {
    const slug = url.match(/\/product-\d+-([a-z0-9-]+)/i);
    if (!slug) return null;
    return slug[1]
      .split("-")
      .filter(Boolean)
      .map((w) => (w.toLowerCase() === "hmt" ? "HMT" : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(" ");
  }

  async fetchProduct(url: string): Promise<ProductSnapshot> {
    try {
      const res = await fetch(url, { headers: HMTInSource.HEADERS });
      if (res.status === 200) {
        const html = await res.text();
        return this.parseHtml(url, html);
      }
    } catch (err) {
      console.warn(`HMTInSource fetch failed for ${url}:`, err);
    }

    return {
      url,
      title: "HMT Watch",
      price: null,
      in_stock: false, // SAFE DEFAULT: Never assume in_stock: true on network or parsing failure
      raw: {},
    };
  }

  parseHtml(url: string, html: string): ProductSnapshot {
    // 1. Title: <h3 class="product-title">...</h3>
    let title = "Unknown Product";
    const titleMatch = html.match(/<h3\s+class=["'][^"']*product-title[^"']*["'][^>]*>(.*?)<\/h3>/is);
    if (titleMatch) {
      title = titleMatch[1].replace(/<[^>]+>/g, "").trim() || title;
    }

    // 2. Price: <h4 class="price discountPrice">...</h4> or regex match
    let price: number | null = null;
    const priceMatch = html.match(/<h4\s+class=["'][^"']*price[^"']*discountPrice[^"']*["'][^>]*>(.*?)<\/h4>/is) ||
                       html.match(/<h4\s+class=["'][^"']*discountPrice[^"']*["'][^>]*>(.*?)<\/h4>/is);
    if (priceMatch) {
      const text = priceMatch[1].replace(/<[^>]+>/g, "").replace(/,/g, "");
      const numMatch = text.match(/([\d]+(?:\.\d+)?)/);
      if (numMatch) {
        price = parseFloat(numMatch[1]);
      }
    }

    // 3. Stock parsing:
    // Extract JavaScript variables prodInStock, prodQty, prodMaxOrdQtry
    const prodInStockMatch = html.match(/prodInStock\s*=\s*["'](\w+)["']/i);
    const prodInStock = prodInStockMatch ? prodInStockMatch[1].toLowerCase() : null;

    const prodQtyMatch = html.match(/prodQty\s*=\s*(?:parseInt\()?["']?(\d+)["']?\)?/i);
    const prodQty = prodQtyMatch ? parseInt(prodQtyMatch[1], 10) : null;

    const prodMaxMatch = html.match(/prodMaxOrdQtry\s*=\s*(?:parseInt\()?["']?(\d+)["']?\)?/i);
    const prodMax = prodMaxMatch ? parseInt(prodMaxMatch[1], 10) : null;

    // Check for explicit "Notify Me" or "Out of Stock" button/action
    const hasNotifyBtn = /id=["']notifyMe["']/i.test(html) ||
                         /onclick=["']notifyMe/i.test(html) ||
                         />\s*Notify Me\s*</i.test(html);
    const hasOutOfStockBadge = /class=["'][^"']*outofstock[^"']*["']/i.test(html) ||
                               /Out\s+of\s+Stock/i.test(html) ||
                               /Coming\s+Soon/i.test(html);

    // Explicit Add to Cart action present
    const hasAddCartAction = (/add_cart\(/i.test(html) || /class=["'][^"']*add-to-cart[^"']*["']/i.test(html)) && !hasNotifyBtn;

    let inStock = false;
    if (hasNotifyBtn || hasOutOfStockBadge || prodInStock === "no" || prodQty === 0) {
      inStock = false;
    } else if (prodInStock === "yes" && (prodQty === null || prodQty > 0)) {
      inStock = true;
    } else if (hasAddCartAction && prodInStock !== "no" && prodQty !== 0) {
      inStock = true;
    }

    // 4. Image URL:
    let imageUrl: string | null = null;
    const imgMatch = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
                     html.match(/<div\s+class=["'][^"']*(?:img-container|preview-pic)[^"']*["'][^>]*>\s*<img\s+[^>]*src=["']([^"']+)["']/i);
    if (imgMatch) {
      const src = imgMatch[1];
      if (src.startsWith("http")) {
        imageUrl = src;
      } else {
        imageUrl = `${HMTInSource.BASE_URL}/${src.replace(/^\//, "")}`;
      }
    }

    // 5. Collection:
    let collection: string | null = null;
    const colMatch = html.match(/<ol\s+class=["']breadcrumb["'][^>]*>.*?<li>.*?<\/li>\s*<li>(.*?)<\/li>/is);
    if (colMatch) {
      collection = colMatch[1].replace(/<[^>]+>/g, "").trim() || null;
    }

    return {
      url,
      title,
      price,
      in_stock: inStock,
      raw: {
        image_url: imageUrl,
        collection,
        prodInStock,
        prodQty,
        prodMaxOrdQtry: prodMax,
      },
    };
  }
}

