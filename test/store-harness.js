// Shared test harness for the e-commerce lane. Nothing here touches a real
// network: every outbound call is recorded and answered from a table, so a
// test that accidentally reaches out fails rather than goes slow.

import { resetStoreBackend } from "../store-backends.js";

const COMMERCE_ENV = [
  "STORE_BACKEND",
  "SHOPIFY_STORE_DOMAIN",
  "SHOPIFY_STOREFRONT_TOKEN",
  "SHOPIFY_API_VERSION",
  "ECOMMERCE_CATALOGUE_URL",
  "ECOMMERCE_CATALOGUE_FILE",
  "ECOMMERCE_HTTP_TIMEOUT_MS",
];

/** Put the process back to "no store configured" between tests. */
export function cleanCommerceEnv() {
  for (const name of COMMERCE_ENV) delete process.env[name];
  resetStoreBackend();
}

export function restoreFetch(realFetch) {
  global.fetch = realFetch;
  cleanCommerceEnv();
}

/** Install a fetch stub that records every request and answers it.
 * `handler(url, init)` returns { status, body } or { status, text }. A body
 * object is served as JSON text, which is what both backends read. */
export function stubNetwork(handler) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({
      url: String(url),
      method: init.method || "GET",
      headers: init.headers || {},
      body: typeof init.body === "string" ? safeParse(init.body) : init.body,
      redirect: init.redirect,
      hasTimeoutSignal: Boolean(init.signal),
    });
    const route = await handler(String(url), init, calls.length - 1);
    if (route === undefined) throw new Error("unstubbed request: " + (init.method || "GET") + " " + url);
    if (route.throw) throw new TypeError(route.throw);
    const text = typeof route.body === "string" ? route.body : JSON.stringify(route.body ?? {});
    return {
      status: route.status ?? 200,
      headers: { get: (name) => route.headers?.[String(name).toLowerCase()] ?? null },
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  };
  return calls;
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** A fetch stub for a Shopify shop: answers GraphQL by which query it is.
 * `routes` maps a marker in the query text to a response, first match wins. */
export function stubShopify(routes) {
  return stubNetwork((url, init) => {
    const query = String(init.body ? JSON.parse(init.body).query : "");
    for (const [marker, response] of Object.entries(routes)) {
      if (query.includes(marker)) {
        return typeof response === "function" ? response(query, JSON.parse(init.body).variables || {}) : response;
      }
    }
    throw new Error("unstubbed Shopify query: " + query.slice(0, 80));
  });
}

/** A fetch stub that never answers on its own, so a test proves the outbound
 * deadline is real rather than asserting a constant.
 *
 * The abort listener is the path under test. The backstop timer exists because
 * `AbortSignal.timeout` uses an unref'd timer: with nothing else ref'd the
 * event loop empties before it fires, and Node 20 and 22 kill the test file
 * with "Promise resolution is still pending". The backstop keeps the loop alive
 * long enough for the real deadline to win, and names itself so a test can tell
 * the two apart rather than passing on the wrong path.
 */
export function stubHangingNetwork({ backstopMs = 2000 } = {}) {
  const calls = [];
  global.fetch = (url, init = {}) => {
    calls.push({ url: String(url), signal: init.signal });
    return new Promise((resolve, reject) => {
      let timer = null;
      const settle = (err) => {
        if (timer) clearTimeout(timer);
        init.signal?.removeEventListener("abort", onAbort);
        reject(err);
      };
      const onAbort = () => settle(new Error("the call's own deadline fired"));
      timer = setTimeout(() => settle(new Error("HARNESS BACKSTOP: the deadline never fired")), backstopMs);
      if (!init.signal) settle(new TypeError("no timeout signal on the outbound call"));
      else init.signal.addEventListener("abort", onAbort, { once: true });
    });
  };
  return calls;
}

export const SHOPIFY_PRODUCT = {
  handle: "merino-tee",
  title: "Merino Crew Tee",
  description: "17.5 micron merino.",
  onlineStoreUrl: "https://shop.example.myshopify.com/products/merino-tee",
  updatedAt: "2026-12-20T01:00:00Z",
  availableForSale: true,
  totalInventory: 20,
  tracksInventory: true,
  priceRangeV2: {
    minVariantPrice: { amount: "89.00", currencyCode: "AUD" },
    maxVariantPrice: { amount: "99.00", currencyCode: "AUD" },
  },
  variants: {
    nodes: [
      {
        title: "M / Navy",
        id: "gid://shopify/ProductVariant/1",
        sku: "MT-M-NAVY",
        availableForSale: true,
        price: { amount: "89.00", currencyCode: "AUD" },
        compareAtPrice: null,
        inventoryQuantity: 7,
        inventoryTracker: "ecommerce",
        selectedOptions: [
          { name: "Size", value: "M" },
          { name: "Colour", value: "Navy" },
        ],
      },
      {
        title: "L / Navy",
        id: "gid://shopify/ProductVariant/2",
        sku: "MT-L-NAVY",
        availableForSale: false,
        price: { amount: "89.00", currencyCode: "AUD" },
        compareAtPrice: null,
        inventoryQuantity: 0,
        inventoryTracker: "ecommerce",
        selectedOptions: [
          { name: "Size", value: "L" },
          { name: "Colour", value: "Navy" },
        ],
      },
      {
        title: "XL / Navy",
        id: "gid://shopify/ProductVariant/3",
        sku: "MT-XL-NAVY",
        availableForSale: true,
        price: { amount: "99.00", currencyCode: "AUD" },
        compareAtPrice: null,
        inventoryQuantity: 340,
        inventoryTracker: "none",
        selectedOptions: [
          { name: "Size", value: "XL" },
          { name: "Colour", value: "Navy" },
        ],
      },
    ],
  },
};

/** A catalogue document with the awkward cases the readers have to survive:
 * no availability anywhere, a variant with no price, a policy with HTML, and
 * no shipping table at all. */
export const PLAIN_STORE = {
  store: { name: "Quiet Outfitters", base_url: "https://quiet.example.com", currency: "AUD" },
  products: [
    {
      handle: "canvas-apron",
      title: "Canvas Apron",
      url: "https://quiet.example.com/products/canvas-apron",
      price: 64,
      variants: [{ sku: "APR-1" }],
    },
  ],
  policies: {
    shipping: {
      url: "https://quiet.example.com/policies/shipping",
      body: "<p>We post Australia Post.</p><p>Orders leave within two business days, <b>excluded</b>.</p>",
    },
  },
};
