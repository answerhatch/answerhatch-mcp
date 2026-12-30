// Backend-level tests for the e-commerce lane: how a store's own words become
// structured facts, and what happens when a store has no words to give.
// Nothing here touches a real network: fetch and DNS are both stubbed, so a
// test that tried to reach out would fail instead of going slow.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEMO_STORE,
  JsonCatalogueBackend,
  MockStoreBackend,
  NotConfiguredBackend,
  ShopifyStorefrontBackend,
  UnknownBackend,
  availabilityFromQuantity,
  readAvailability,
  readQuantity,
  resolveBackend,
  variantLine,
} from "../store-backends.js";
import { isPublicAddress } from "../ssrf-guard.js";
import {
  PLAIN_STORE,
  SHOPIFY_PRODUCT,
  cleanCommerceEnv,
  restoreFetch,
  stubHangingNetwork,
  stubNetwork,
  stubShopify,
} from "./store-harness.js";

const realFetch = global.fetch;
const tmp = mkdtempSync(join(tmpdir(), "answerhatch-mcp-"));
const SHOPIFY_DOMAIN = "shop.example.myshopify.com";
const SHOPIFY_TOKEN = "shpat_0123456789abcdef_must_not_appear";

const PUBLIC_DNS = async () => [{ address: "93.184.216.34", family: 4 }];

function shopify(deps = {}) {
  return new ShopifyStorefrontBackend({ domain: SHOPIFY_DOMAIN, accessToken: SHOPIFY_TOKEN, ...deps });
}

function jsonFeedFile(name, document) {
  const path = join(tmp, name);
  writeFileSync(path, JSON.stringify(document));
  return new JsonCatalogueBackend({ filePath: path });
}

function feedAt(url, document, lookupImpl = PUBLIC_DNS) {
  return new JsonCatalogueBackend({ url, lookupImpl });
}

beforeEach(() => {
  cleanCommerceEnv();
  global.fetch = async () => {
    throw new Error("fetch called before the test stubbed it");
  };
});

after(() => {
  restoreFetch(realFetch);
  rmSync(tmp, { recursive: true, force: true });
});

// ----- Shopify Storefront adapter -----

test("a Shopify shop with no domain and no token refuses without a request", async () => {
  const calls = stubNetwork(() => {
    throw new Error("must not fetch without credentials");
  });
  const noDomain = await new ShopifyStorefrontBackend({ accessToken: SHOPIFY_TOKEN }).searchProducts({ query: "tee" });
  assert.equal(noDomain.status, "not_configured");
  assert.match(noDomain.message, /SHOPIFY_STORE_DOMAIN/);

  const noToken = await new ShopifyStorefrontBackend({ domain: SHOPIFY_DOMAIN }).getProduct({ handleOrId: "merino-tee" });
  assert.equal(noToken.status, "not_configured");
  assert.match(noToken.message, /SHOPIFY_STOREFRONT_TOKEN/);
  assert.ok(!noToken.message.includes(SHOPIFY_TOKEN), "a refusal must not echo the token");
  assert.equal(calls.length, 0, "a missing credential is not a reason to make a request");
});

test("the Shopify adapter reads the Storefront response without inventing anything", async () => {
  const calls = stubShopify({
    "products(": { status: 200, body: { data: { products: { nodes: [SHOPIFY_PRODUCT] } } } },
  });
  const result = await shopify().searchProducts({ query: "merino tee", limit: 3 });
  assert.equal(result.status, "ok");
  assert.equal(result.products.length, 1);
  const product = result.products[0];
  assert.equal(product.handle, "merino-tee");
  assert.equal(product.price_range, "$89 to $99 AUD");
  assert.equal(product.currency, "AUD");
  assert.equal(product.availability, "in_stock");
  assert.equal(product.url, "https://shop.example.myshopify.com/products/merino-tee");
  assert.equal(product.variants_count, 3);
  // The first option keeps its name, the rest are values, which is how the
  // shop renders the title on the product page.
  assert.match(product.variants_summary, /Size M \/ Navy/);
  assert.deepEqual(calls[0].body.variables, { q: "merino tee", first: 9 });
  assert.equal(calls[0].method, "POST");
  assert.match(calls[0].url, /^https:\/\/shop\.example\.myshopify\.com\/api\/2024-10\/graphql\.json$/);
  assert.equal(calls[0].headers["x-shopify-storefront-access-token"], SHOPIFY_TOKEN);
});

test("the Shopify query documents are queries only, never mutations", async () => {
  const calls = stubShopify({
    "products(": (query) => ({ status: 200, body: { data: { products: { nodes: [] } } } }),
    "node(id:": { status: 200, body: { data: { node: null } } },
    "shop {": { status: 200, body: { data: { shop: {} } } },
  });
  const backend = shopify();
  await backend.searchProducts({ query: "tee" });
  await backend.getProduct({ handleOrId: "merino-tee" });
  await backend.getProduct({ handleOrId: "1234567890" });
  await backend.getPolicy({ topic: "returns" });
  await backend.quoteShippingHint({ postcodeOrZone: "2619" });
  assert.ok(calls.length >= 5);
  for (const call of calls) {
    assert.equal(call.method, "POST");
    assert.match(call.url, /\/graphql\.json$/);
    assert.match(call.body.query, /^\s*query\b/, "only query documents leave this server");
    assert.doesNotMatch(call.body.query, /mutation/i);
    assert.equal(call.body.operationName, undefined);
  }
});

test("a numeric id reads the product node and a handle reads the handle filter", async () => {
  const byHandle = stubShopify({
    "products(": (query, variables) => ({
      status: 200,
      body: { data: { products: { nodes: variables.q === "handle:merino-tee" ? [SHOPIFY_PRODUCT] : [] } } },
    }),
  });
  const handleResult = await shopify().getProduct({ handleOrId: "merino-tee" });
  assert.equal(handleResult.status, "ok");
  assert.equal(byHandle[0].body.variables.q, "handle:merino-tee");

  const byId = stubShopify({
    "node(id:": (query, variables) => ({
      status: 200,
      body: { data: { node: { __typename: "Product", ...SHOPIFY_PRODUCT } } },
    }),
  });
  const idResult = await shopify().getProduct({ handleOrId: "1234567890" });
  assert.equal(idResult.status, "ok");
  assert.equal(byId[0].body.variables.id, "gid://shopify/Product/1234567890");
  assert.match(byId[0].body.query, /\.\.\. on Product/);
});

test("a Shopify handle with quote characters is passed as a variable, not stitched into the query", async () => {
  const calls = stubShopify({
    "products(": { status: 200, body: { data: { products: { nodes: [] } } } },
  });
  const hostile = 'x" }, first: 999) { secrets { nodes { title } } }';
  const result = await shopify().getProduct({ handleOrId: hostile });
  assert.equal(result.status, "not_found");
  // The hostile text travels in variables, where it is data, and the query
  // document itself stays the one this server wrote.
  assert.equal(calls[0].body.variables.q, "handle:" + hostile);
  assert.equal(calls[0].body.query.includes("secrets"), false);
});

test("a Shopify variant the shop does not track reports no quantity", async () => {
  stubShopify({ "products(": { status: 200, body: { data: { products: { nodes: [SHOPIFY_PRODUCT] } } } } });
  const backend = shopify();

  const tracked = await backend.checkAvailability({ handleOrId: "merino-tee", variant: "Size M / Navy" });
  assert.equal(tracked.status, "ok");
  assert.equal(tracked.availability, "in_stock");
  assert.equal(tracked.quantity, 7);

  const untracked = await backend.checkAvailability({ handleOrId: "merino-tee", variant: "Size XL / Navy" });
  assert.equal(untracked.availability, "in_stock");
  assert.equal("quantity" in untracked, false, "inventoryTracker none means no number is published");
  assert.match(untracked.quantity_note, /not inventory tracked/);

  const soldOut = await backend.checkAvailability({ handleOrId: "merino-tee", variant: "Size L / Navy" });
  assert.equal(soldOut.availability, "out_of_stock");
  assert.equal(soldOut.quantity, 0);

  const missing = await backend.checkAvailability({ handleOrId: "merino-tee", variant: "Size XXXL / Pink" });
  assert.equal(missing.status, "not_found");
  assert.match(missing.message, /Published variants: Size M \/ Navy, Size L \/ Navy, Size XL \/ Navy/);
});

test("a product with no variant nodes quotes the product flag rather than sold out", async () => {
  const bare = { ...SHOPIFY_PRODUCT, availableForSale: null, variants: { nodes: [] }, totalInventory: null, tracksInventory: false };
  stubShopify({ "products(": { status: 200, body: { data: { products: { nodes: [bare] } } } } });
  const result = await shopify().checkAvailability({ handleOrId: "merino-tee" });
  assert.equal(result.status, "ok");
  assert.equal(result.availability, "unknown");
  assert.equal("quantity" in result, false);
  assert.match(result.quantity_note, /no variant list/);
});

test("a Shopify field the shop's API version lacks answers unavailable with the shop's words", async () => {
  stubShopify({
    "products(": {
      status: 200,
      body: { errors: [{ message: "Field 'priceRangeV2' doesn't exist on type 'Product'", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }] },
    },
  });
  const result = await shopify().searchProducts({ query: "tee" });
  assert.equal(result.status, "unavailable");
  assert.match(result.message, /Field 'priceRangeV2' doesn't exist on type 'Product'/);
  assert.match(result.message, /SHOPIFY_API_VERSION/);
});

test("a rejected Storefront token answers not_configured and never repeats the token", async () => {
  const calls = stubShopify({ "products(": { status: 403, body: { errors: [{ message: "Access denied for Storefront API" }] } } });
  const result = await shopify().searchProducts({ query: "tee" });
  assert.equal(result.status, "not_configured");
  assert.match(result.message, /rejected the Storefront token/);
  assert.ok(!result.message.includes(SHOPIFY_TOKEN));
  assert.equal(calls.length, 1, "one try, then a plain answer");
});

test("a Shopify policy excerpt is the shop's own words and says when it was trimmed", async () => {
  const short = "<p>We post Australia Post from Melbourne.</p><p>NZ orders take five days.</p>";
  const long = "<p>" + "Sentence about packing times. ".repeat(40) + "The end.</p>";
  stubShopify({
    shippingPolicy: { status: 200, body: { data: { shop: { name: "Shop", shippingPolicy: { id: "gid://x/1", title: "Shipping policy", body: short, url: "https://" + SHOPIFY_DOMAIN + "/policies/shipping-policy" } } } } },
    refundPolicy: { status: 200, body: { data: { shop: { shippingPolicy: null, refundPolicy: { title: "Refunds", body: long, url: "https://" + SHOPIFY_DOMAIN + "/policies/refund-policy" } } } } },
    termsOfService: { status: 200, body: { data: { shop: { termsOfService: null } } } },
  });
  const backend = shopify();
  const shipping = await backend.getPolicy({ topic: "shipping" });
  assert.equal(shipping.status, "ok");
  assert.equal(shipping.excerpt, "We post Australia Post from Melbourne. NZ orders take five days.");
  assert.equal(shipping.source_url, "https://" + SHOPIFY_DOMAIN + "/policies/shipping-policy");
  assert.equal(shipping.excerpt_truncated, undefined);

  const refunds = await backend.getPolicy({ topic: "returns" });
  assert.equal(refunds.excerpt_truncated, true);
  assert.ok(refunds.published_length > 600);
  assert.ok(refunds.excerpt.endsWith("."), "a trimmed excerpt stops at a sentence boundary");

  const terms = await backend.getPolicy({ topic: "terms" });
  assert.equal(terms.status, "not_published");
});

test("warranty is not a Shopify policy and the answer says where it would live", async () => {
  const calls = stubShopify({ "shop {": { status: 200, body: { data: { shop: {} } } } });
  const result = await shopify().getPolicy({ topic: "warranty" });
  assert.equal(result.status, "not_published");
  assert.match(result.message, /not one of them/);
  assert.match(result.message, /crawl/);
  assert.equal(calls.length, 0, "no query is needed to know Shopify has no warranty policy");
});

test("Shopify shipping refuses to invent a rate and hands over what the shop does publish", async () => {
  stubShopify({
    shipsToCountries: { status: 200, body: { data: { shop: { shipsToCountries: ["AU", "NZ"] } } } },
  });
  const result = await shopify().quoteShippingHint({ postcodeOrZone: "2619", weightGrams: 400 });
  assert.equal(result.status, "not_configured");
  assert.deepEqual(result.ships_to_countries, ["AU", "NZ"]);
  assert.doesNotMatch(result.message, /\$\s?\d/, "no cost may appear in a refusal");
  assert.match(result.message, /checkout/);
});

test("every Shopify call carries a deadline", async () => {
  process.env.ECOMMERCE_HTTP_TIMEOUT_MS = "300";
  const calls = stubHangingNetwork();
  const started = Date.now();
  const result = await shopify().searchProducts({ query: "tee" });
  assert.equal(result.status, "unavailable");
  assert.match(result.message, /could not reach the Shopify shop/);
  assert.match(result.message, /own deadline fired/, "the abort path must be the one that ended the call");
  assert.doesNotMatch(result.message, /BACKSTOP/, "the harness backstop beat the real deadline, so nothing was proved");
  assert.ok(calls[0].signal, "the outbound call was given an abort signal");
  assert.ok(Date.now() - started < 1500, "the deadline fired instead of the call hanging");
  delete process.env.ECOMMERCE_HTTP_TIMEOUT_MS;
});

// ----- the generic JSON catalogue feed -----

test("a catalogue file answers the whole protocol with no network at all", async () => {
  const calls = stubNetwork(() => {
    throw new Error("a file feed must not fetch");
  });
  const backend = jsonFeedFile("plain.json", PLAIN_STORE);
  const search = await backend.searchProducts({ query: "apron" });
  assert.equal(search.status, "ok");
  assert.equal(search.products[0].title, "Canvas Apron");
  assert.equal(search.products[0].availability, "unknown", "the feed says nothing about stock");
  assert.equal(search.products[0].price_range, "$64 AUD");

  const policy = await backend.getPolicy({ topic: "shipping" });
  assert.equal(policy.excerpt, "We post Australia Post. Orders leave within two business days, excluded.");
  assert.equal((await backend.getPolicy({ topic: "returns" })).status, "not_published");

  const shipping = await backend.quoteShippingHint({ postcodeOrZone: "2619" });
  assert.equal(shipping.status, "not_configured");
  assert.doesNotMatch(shipping.message, /\$\s?\d/);
  assert.equal(calls.length, 0);
});

test("a feed is fetched over https, guarded, once, and with a deadline", async () => {
  let responses = 0;
  const calls = stubNetwork((url) => {
    responses += 1;
    return responses === 1
      ? { status: 200, body: JSON.stringify(PLAIN_STORE) }
      : { status: 500, body: "gone" };
  });
  const backend = feedAt("https://catalogue.example.com/feed.json", PLAIN_STORE);
  const first = await backend.getProduct({ handleOrId: "canvas-apron" });
  assert.equal(first.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].redirect, "manual", "redirects are followed by this server, not by fetch");
  assert.ok(calls[0].hasTimeoutSignal);

  // A feed that disappears mid-conversation must not make the earlier answer
  // untrue, and must not be retried on every question.
  const second = await backend.getProduct({ handleOrId: "canvas-apron" });
  assert.equal(second.status, "ok");
  assert.equal(calls.length, 1);
});

test("a feed URL that points somewhere this server must not reach is refused", async () => {
  const privateDns = async (host) => [{ address: "169.254.169.254", family: 4 }];
  const loopbackDns = async () => [{ address: "127.0.0.1", family: 4 }];
  const cases = [
    ["http://catalogue.example.com/feed.json", PUBLIC_DNS, /must be https/],
    ["https://127.0.0.1:8443/feed.json", PUBLIC_DNS, /not a public address/],
    ["https://10.0.0.5/feed.json", PUBLIC_DNS, /not a public address/],
    ["https://169.254.169.254/latest/meta-data/", PUBLIC_DNS, /not a public address/],
    ["https://[::1]/feed.json", PUBLIC_DNS, /not a public address/],
    ["https://[fd00::1234]/feed.json", PUBLIC_DNS, /not a public address/],
    ["https://192.168.1.1/feed.json", PUBLIC_DNS, /not a public address/],
    ["https://catalogue.example.com/feed.json", loopbackDns, /resolves to 127\.0\.0\.1/],
    ["https://metadata.internal/feed.json", privateDns, /resolves to 169\.254\.169\.254/],
    ["https://user:hunter2@catalogue.example.com/feed.json", PUBLIC_DNS, /must not carry credentials/],
    ["not a url at all", PUBLIC_DNS, /valid URL/],
  ];
  for (const [url, lookupImpl, expect] of cases) {
    const calls = stubNetwork(() => {
      throw new Error("a refused URL must never be fetched: " + url);
    });
    const result = await feedAt(url, null, lookupImpl).getProduct({ handleOrId: "x" });
    assert.equal(result.status, "blocked", url + " should be blocked");
    assert.match(result.message, expect, url);
    assert.equal(calls.length, 0, url + " must not be fetched");
    assert.ok(!result.message.includes("hunter2"), "a refusal must not repeat a credential from the URL");
  }
});

test("a public host that redirects to loopback is stopped at the second hop", async () => {
  const calls = stubNetwork((url) => {
    if (url.includes("catalogue.example.com")) {
      return { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data/" }, body: "" };
    }
    throw new Error("the metadata address must never be fetched");
  });
  const result = await feedAt("https://catalogue.example.com/feed.json", null, PUBLIC_DNS).getProduct({ handleOrId: "x" });
  assert.equal(result.status, "blocked");
  assert.match(result.message, /169\.254\.169\.254/);
  assert.equal(calls.length, 1, "only the public hop was ever requested");
});

test("a feed that answers badly says so instead of serving an empty shop", async () => {
  const cases = [
    ["HTTP 503", () => ({ status: 503, body: "upstream down" }), /HTTP 503/],
    ["not JSON", () => ({ status: 200, body: "<html>Cloudflare</html>" }), /not JSON/],
    ["no products array", () => ({ status: 200, body: { shop: "sorry" } }), /no products array/],
  ];
  for (const [label, response, expect] of cases) {
    stubNetwork(() => response());
    const result = await feedAt("https://catalogue.example.com/feed.json", null, PUBLIC_DNS).searchProducts({ query: "tee" });
    assert.equal(result.status, "unavailable", label);
    assert.match(result.message, expect, label);
  }
});

test("an unreachable feed is unavailable and not a shop with nothing in it", async () => {
  global.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const result = await feedAt("https://catalogue.example.com/feed.json", null, PUBLIC_DNS).searchProducts({ query: "tee" });
  assert.equal(result.status, "unavailable");
  assert.match(result.message, /catalogue\.example\.com/);
  assert.ok(result.checked_at);
});

test("a host with no address is unreachable, not refused", async () => {
  const calls = stubNetwork(() => {
    throw new Error("a host with no address must never be fetched");
  });
  const neverResolves = async () => {
    throw Object.assign(new Error("queryA ENOTFOUND catalogue.invalid"), { code: "ENOTFOUND" });
  };
  const result = await feedAt("https://catalogue.invalid/feed.json", null, neverResolves).searchProducts({ query: "tee" });
  assert.equal(result.status, "unavailable", "tonight's DNS problem is not a policy refusal");
  assert.match(result.message, /could not be resolved/);
  assert.equal(calls.length, 0);
});

test("a catalogue file that is not there is unavailable, not an empty shop", async () => {
  const backend = new JsonCatalogueBackend({ filePath: join(tmp, "absent.json") });
  const result = await backend.getProduct({ handleOrId: "x" });
  assert.equal(result.status, "unavailable");
  assert.match(result.message, /could not read the catalogue feed/);
});

test("every answer carries when it was read and where from", async () => {
  const result = await new MockStoreBackend().searchProducts({ query: "merino" });
  assert.ok(Date.parse(result.checked_at), "checked_at is a real timestamp");
  assert.equal(result.source_url, "https://shop.example.com.au");
  assert.equal(result.data_as_of, "2026-12-28T23:00:00+10:00");
  assert.equal(result.backend, "mock");
});

// ----- honesty in the small readers -----

test("a missing quantity is never zero", () => {
  for (const value of [undefined, null, "", "  ", "abc", "-1", 2.5, NaN, {}, []]) {
    assert.equal(readQuantity(value), null, JSON.stringify(value) + " is not a published quantity");
  }
  assert.equal(readQuantity(0), 0, "a published zero is a real answer");
  assert.equal(readQuantity("12"), 12);
});

test("low stock only comes from a threshold the store declared", () => {
  assert.equal(availabilityFromQuantity(2, undefined), "in_stock", "no threshold means no opinion");
  assert.equal(availabilityFromQuantity(2, 2), "low_stock");
  assert.equal(availabilityFromQuantity(3, 2), "in_stock");
  assert.equal(availabilityFromQuantity(0, undefined), "out_of_stock");
  assert.equal(availabilityFromQuantity(null, 2), "unknown");
});

test("availability words the store uses are read, anything else is unknown", () => {
  assert.equal(readAvailability("Sold Out"), "out_of_stock");
  assert.equal(readAvailability("in-stock"), "in_stock");
  assert.equal(readAvailability("available"), "in_stock");
  assert.equal(readAvailability(false), "out_of_stock");
  assert.equal(readAvailability("tricky"), "unknown");
  assert.equal(readAvailability(undefined), "unknown");
});

test("a variant line stands on its own", () => {
  assert.equal(
    variantLine({ label: "Size M / Navy", price: 89, currency: "AUD", availability: "in_stock" }),
    "Size M / Navy: $89 AUD, in stock"
  );
  assert.equal(
    variantLine({ options: [{ name: "Size", value: "M" }, { name: "Colour", value: "Navy" }], price: 89, currency: "AUD", availability: "low_stock" }),
    "Size M / Navy: $89 AUD, low stock"
  );
  assert.equal(
    variantLine({ label: "One size", price: 89.5, currency: "aud", availability: "unknown" }),
    "One size: $89.50 AUD, stock not published"
  );
  assert.equal(
    variantLine({ label: "One size", price: null, currency: null, availability: "out_of_stock" }),
    "One size: price not published, out of stock"
  );
  assert.equal(variantLine({ title: "Default Title", price: 10, currency: "AUD", availability: "in_stock" }), "the standard option: $10 AUD, in stock");
});

// ----- which backend is in play -----

test("with nothing configured every question is answered, not thrown", async () => {
  const calls = stubNetwork(() => {
    throw new Error("nothing is configured, so nothing may be fetched");
  });
  const backend = resolveBackend({});
  assert.ok(backend instanceof NotConfiguredBackend);
  const results = await Promise.all([
    backend.searchProducts({ query: "tee" }),
    backend.getProduct({ handleOrId: "x" }),
    backend.checkAvailability({ handleOrId: "x" }),
    backend.getPolicy({ topic: "returns" }),
    backend.quoteShippingHint({ postcodeOrZone: "2619" }),
  ]);
  for (const result of results) {
    assert.equal(result.status, "not_configured");
    assert.match(result.message, /STORE_BACKEND/);
    assert.ok(result.checked_at);
    assert.equal(result.source_url, null);
  }
  assert.equal(calls.length, 0);
});

test("a store backend the operator mistyped answers rather than crashing the server", async () => {
  const backend = resolveBackend({ STORE_BACKEND: "magentoo" });
  assert.ok(backend instanceof UnknownBackend);
  const result = await backend.searchProducts({ query: "tee" });
  assert.equal(result.status, "not_configured");
  assert.match(result.message, /magentoo/);
  assert.match(result.message, /shopify, json, mock/);
});

test("the environment picks the backend, and an explicit choice wins", () => {
  assert.ok(resolveBackend({ SHOPIFY_STORE_DOMAIN: "shop.example.com" }) instanceof ShopifyStorefrontBackend);
  assert.ok(resolveBackend({ ECOMMERCE_CATALOGUE_URL: "https://catalogue.example.com/feed.json" }) instanceof JsonCatalogueBackend);
  assert.ok(resolveBackend({ STORE_BACKEND: "mock" }) instanceof MockStoreBackend);
  const both = resolveBackend({
    STORE_BACKEND: "shopify",
    SHOPIFY_STORE_DOMAIN: "shop.example.com",
    ECOMMERCE_CATALOGUE_URL: "https://catalogue.example.com/feed.json",
  });
  assert.ok(both instanceof ShopifyStorefrontBackend);
});

// ----- the shipping table -----

test("shipping bands are matched from the store's own table", async () => {
  const backend = new MockStoreBackend();
  const metro = await backend.quoteShippingHint({ postcodeOrZone: "2000", weightGrams: 400 });
  assert.equal(metro.status, "ok");
  assert.equal(metro.shipping.zone, "Sydney metro");
  assert.equal(metro.shipping.rate, 12.5);
  assert.deepEqual(metro.alternatives.map((a) => a.rate), [18]);

  const regional = await backend.quoteShippingHint({ postcodeOrZone: "2619", weightGrams: 900 });
  assert.equal(regional.shipping.zone, "Regional NSW");
  assert.equal(regional.shipping.rate, 21);

  const byName = await backend.quoteShippingHint({ postcodeOrZone: "interstate" });
  assert.equal(byName.shipping.zone, "Interstate");

  const tooHeavy = await backend.quoteShippingHint({ postcodeOrZone: "2000", weightGrams: 9000 });
  assert.equal(tooHeavy.status, "not_found");
  assert.match(tooHeavy.message, /9000 g/);

  const unwritten = await backend.quoteShippingHint({ postcodeOrZone: "0800" });
  assert.equal(unwritten.status, "not_found");
  assert.match(unwritten.message, /Sydney metro, Regional NSW, Interstate/);

  const blank = await backend.quoteShippingHint({ postcodeOrZone: "  " });
  assert.equal(blank.status, "not_configured");
});

test("a feed with no stock figures answers unknown for every variant", async () => {
  const backend = jsonFeedFile("quiet-no-stock.json", PLAIN_STORE);
  const result = await backend.checkAvailability({ handleOrId: "canvas-apron" });
  assert.equal(result.status, "ok");
  assert.equal(result.availability, "unknown");
  assert.equal("quantity" in result, false);
  assert.match(result.quantity_note, /publishes no quantity/);
});

test("a variant the store does not list is refused with the list it does publish", async () => {
  const result = await new MockStoreBackend().checkAvailability({ handleOrId: "merino-tee", variant: "Size XXL / Neon" });
  assert.equal(result.status, "not_found");
  assert.match(result.message, /Size S \/ Charcoal, Size M \/ Navy, Size L \/ Navy, Size XL \/ Charcoal/);
});

test("several variants report per-variant stock instead of a total the shop never published", async () => {
  const result = await new MockStoreBackend().checkAvailability({ handleOrId: "merino-tee" });
  assert.equal(result.status, "ok");
  assert.equal(result.availability, "in_stock");
  assert.equal("quantity" in result, false, "no store publishes one number for four variants");
  assert.deepEqual(result.variants_stock, [
    "Size S / Charcoal: out of stock, 0 published",
    "Size M / Navy: in stock, 7 published",
    "Size L / Navy: low stock, 2 published",
    "Size XL / Charcoal: in stock, 11 published",
  ]);
});

test("the demo fixture covers the awkward cases so the offline demo is honest", () => {
  const handles = DEMO_STORE.products.map((p) => p.handle);
  assert.ok(handles.includes("merino-sock"), "a product with no stock figure at all");
  assert.equal(DEMO_STORE.policies.warranty, undefined, "a policy the shop never published");
  assert.ok(DEMO_STORE.shipping.zones.length >= 2);
});

// ----- the address table itself -----

test("a busy product list stays readable, and both backends cap it the same way", async () => {
  const sizes = ["XS", "S", "M", "L", "XL", "XXL"];
  const wide = {
    ...PLAIN_STORE,
    products: [
      {
        handle: "broad-tee",
        title: "Broad Tee",
        url: "https://quiet.example.com/products/broad-tee",
        variants: sizes.map((size) => ({ label: "Size " + size, price: 45, currency: "AUD" })),
      },
    ],
  };
  const catalogue = await jsonFeedFile("wide.json", wide).searchProducts({ query: "broad" });
  assert.equal(catalogue.products[0].variants_summary, "Size XS, Size S, Size M, Size L, +2 more");
  assert.equal(catalogue.products[0].variants_count, 6);

  const six = {
    ...SHOPIFY_PRODUCT,
    variants: {
      nodes: sizes.map((size, i) => ({
        title: size,
        id: "gid://shopify/ProductVariant/" + i,
        sku: "BT-" + size,
        availableForSale: true,
        price: { amount: "45.00", currencyCode: "AUD" },
        inventoryQuantity: 4,
        inventoryTracker: "ecommerce",
        selectedOptions: [{ name: "Size", value: size }],
      })),
    },
  };
  stubShopify({ "products(": { status: 200, body: { data: { products: { nodes: [six] } } } } });
  const shopifySearch = await shopify().searchProducts({ query: "broad" });
  assert.equal(shopifySearch.products[0].variants_count, 6);
  assert.equal(shopifySearch.products[0].variants_summary, catalogue.products[0].variants_summary);
  assert.equal(shopifySearch.products[0].variants_summary.includes("$"), false, "a summary is labels, not a price list");
});

test("the address table separates public space from everything else", () => {
  const cases = [
    ["8.8.8.8", true],
    ["93.184.216.34", true],
    ["100.64.1.1", false],
    ["100.127.255.255", false],
    ["100.128.0.0", true],
    ["172.15.0.1", true],
    ["172.16.0.1", false],
    ["192.0.2.1", false],
    ["192.88.99.1", false],
    ["198.18.0.1", false],
    ["203.0.113.5", false],
    ["224.0.0.1", false],
    ["255.255.255.255", false],
    ["0.0.0.0", false],
    ["not an ip", false],
    ["::", false],
    ["::1", false],
    ["::ffff:127.0.0.1", false],
    ["2001:db8::1", false],
    ["2001::1", false],
    ["2001:2::1", true],
    ["fe80::1", false],
    ["fc00::1", false],
    ["fd12:3456::1", false],
    ["ff02::1", false],
    ["2606:4700:4700::1111", true],
    ["2002:7f00:1::", false],
    ["2002:c0a8:6329::", false],
    ["2002:5c63:c001::", true],
  ];
  for (const [address, expected] of cases) {
    assert.equal(isPublicAddress(address), expected, address);
  }
});
