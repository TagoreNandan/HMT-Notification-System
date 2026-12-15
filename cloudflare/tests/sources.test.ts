import { describe, expect, it } from "vitest";
import { HMTInSource } from "../src/sources/hmt_in";

describe("HMTInSource HTML & Card Parser", () => {
  const sampleCardHtml = `
    <div class="col-lg-4 col-md-6 col-sm-6 col-xs-12 mb-3 p-0">
      <div class="bc_p_item">
        <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6IjEyMyJ9" class="bc_p_img">
          <img src="https://hmtwatches.in/storage/app/public/image/all_images/kohinoor.jpg" />
        </a>
        <div class="bc_p_detail">
          <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6IjEyMyJ9" class="bc_p_name">
            <span> HMT Kohinoor Yellow Dial </span>
          </a>
          <p>RS. 3999</p>
        </div>
        <div class="inner_down_scroll_top_left" data-original-title="Add to Cart">
          <span class="pointer" onclick="add_cart(123, 1)"><i class="fa fa-shopping-cart"></i></span>
        </div>
      </div>
    </div>
    <div class="col-lg-4 col-md-6 col-sm-6 col-xs-12 mb-3 p-0">
      <div class="bc_p_item">
        <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6IjQ1NiJ9" class="bc_p_img">
          <img src="https://hmtwatches.in/storage/app/public/image/all_images/tareeq.jpg" />
        </a>
        <div class="bc_p_detail">
          <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6IjQ1NiJ9" class="bc_p_name">
            <span> HMT Tareeq Sunray Blue </span>
          </a>
          <p>RS. 2400</p>
          <div class="outofstock"><p class="vote text-danger">Coming Soon</p></div>
        </div>
        <div class="inner_down_scroll_top_left" data-original-title="Notify Me">
          <span class="pointer" onclick="notifyMe(456)"><i class="fa fa-shopping-cart"></i></span>
        </div>
      </div>
    </div>
    <div class="col-lg-4 col-md-6 col-sm-6 col-xs-12 mb-3 p-0">
      <div class="bc_p_item">
        <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6Ijc4OSJ9" class="bc_p_img">
          <img src="https://hmtwatches.in/storage/app/public/image/all_images/ambiguous.jpg" />
        </a>
        <div class="bc_p_detail">
          <a target="_blank" href="https://hmtwatches.in/product_overview?id=eyJpdiI6Ijc4OSJ9" class="bc_p_name">
            <span> HMT Ambiguous Card </span>
          </a>
          <p>RS. 1999</p>
        </div>
      </div>
    </div>
  `;

  const sampleDetailHtml = `
    <!DOCTYPE html>
    <html>
      <head>
        <meta property="og:image" content="https://hmtwatches.in/uploads/kohinoor.jpg" />
      </head>
      <body>
        <ol class="breadcrumb">
          <li>Home</li>
          <li>Mechanical</li>
        </ol>
        <h3 class="product-title">HMT Kohinoor Yellow Dial Mechanical</h3>
        <h4 class="price discountPrice">₹ 3,200.00</h4>
        <input type="hidden" id="is_add_to_cart" value="1" />
        <script>
          var prodInStock = "yes";
          var prodQty = 5;
        </script>
      </body>
    </html>
  `;

  it("parses filter_products cards correctly for in-stock and out-of-stock items", () => {
    const parser = new HMTInSource();
    const products = parser.parseFilterProductsHtml(sampleCardHtml);

    expect(products).toHaveLength(3);

    expect(products[0].title).toBe("HMT Kohinoor Yellow Dial");
    expect(products[0].price).toBe(3999);
    expect(products[0].in_stock).toBe(true);
    expect(products[0].source_product_id).toBe("123");
    expect(products[0].image_url).toBe("https://hmtwatches.in/storage/app/public/image/all_images/kohinoor.jpg");
    expect(products[0].url).toContain("product_overview?id=eyJpdiI6IjEyMyJ9");

    expect(products[1].title).toBe("HMT Tareeq Sunray Blue");
    expect(products[1].price).toBe(2400);
    expect(products[1].in_stock).toBe(false);
    expect(products[1].source_product_id).toBe("456");
    expect(products[1].image_url).toBe("https://hmtwatches.in/storage/app/public/image/all_images/tareeq.jpg");

    // Ambiguous card with no purchase controls must default to in_stock: false
    expect(products[2].title).toBe("HMT Ambiguous Card");
    expect(products[2].in_stock).toBe(false);
  });

  it("parses detail page HTML for title, price, in_stock, image_url, and collection correctly", () => {
    const parser = new HMTInSource();
    const snapshot = parser.parseHtml(
      "https://hmtwatches.in/product_overview?id=789",
      sampleDetailHtml
    );

    expect(snapshot.title).toBe("HMT Kohinoor Yellow Dial Mechanical");
    expect(snapshot.price).toBe(3200);
    expect(snapshot.in_stock).toBe(true);
    expect(snapshot.raw.image_url).toBe("https://hmtwatches.in/uploads/kohinoor.jpg");
    expect(snapshot.raw.collection).toBe("Mechanical");
  });

  it("detects OUT_OF_STOCK when is_add_to_cart is 0 in detail HTML", () => {
    const outOfStockHtml = sampleDetailHtml
      .replace('value="1"', 'value="0"')
      .replace('"yes"', '"no"')
      .replace('prodQty = 5', 'prodQty = 0');

    const parser = new HMTInSource();
    const snapshot = parser.parseHtml(
      "https://hmtwatches.in/product_overview?id=789",
      outOfStockHtml
    );

    expect(snapshot.in_stock).toBe(false);
  });
});

