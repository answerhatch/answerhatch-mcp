// Tool-level tests for the e-commerce lane. These check what the agent
// receives: prose it can quote with a citation, a status the widget can gate
// on, and no path at all to writing to a store or reading a customer.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callTool, createServer, TOOLS } from "../index.js";
import { ECOMMERCE_TOOLS } from "../ecommerce-tools.js";
import { PLAIN_STORE, SHOPIFY_PRODUCT, cleanCommerceEnv, restoreFetch, stubHangingNetwork, stubNetwork } from "./store-harness.js";

const realFetch = global.fetch;
const tmp = mkdtempSync(join(tmpdir(), "answerhatch-tools-"));
const SHOPIFY_DOMAIN = "shop.example.myshopify.com";
const SHOPIFY_TOKEN = "shpat_fedcba9876543210_must_not_appear";
const catalogFile = join(tmp, "catalogue.json");

const text = (result) => result.content[0].text;

async function run(name, args) {
  const result = await callTool(name, args);
  return { ...result, body: text(result) };
}

function useMock() {
  cleanCommerceEnv();
  process.env.STORE_BACKEND = "mock";
}

function useFileCatalogue(document = PLAIN_STORE) {
  writeFileSync(catalogFile, JSON.stringify(document));
  cleanCommerceEnv();
  process.env.ECOMMERCE_CATALOGUE_FILE = catalogFile;
}

function useShopify() {
  cleanCommerceEnv();
  process.env.STORE_BACKEND = "shopify";
  process.env.SHOPIFY_STORE_DOMAIN = SHOPIFY_DOMAIN;
  process.env.SHOPIFY_STOREFRONT_TOKEN = SHOPIFY_TOKEN;
}

function stubShopifyEverything(payloads = {}) {
  return stubNetwork((url, init) => {
    const query = String(JSON.parse(init.body).query);
    const pick = (marker, fallback) => payloads[marker] ?? fallback;
    if (query.includes("products(")) {
      return { status: 200, body: pick("products", { data: { products: { nodes: [SHOPIFY_PRODUCT] } } }) };
    }
    if (query.includes("node(id:")) {
      return { status: 200, body: pick("node", { data: { node: { __typename: "Product", ...SHOPIFY_PRODUCT } } }) };
    }
    if (query.includes("shop {")) {
      return {
        status: 200,
        body: pick("shop", {
          data: {
            shop: {
              name: "Example Shop",
              shipsToCountries: ["AU", "NZ"],
              shippingPolicy: { title: "Shipping", body: "<p>Flat $10 anywhere in Australia.</p>", url: "https://" + SHOPIFY_DOMAIN + "/policies/shipping-policy" },
            },
          },
        }),
      };
    }
    throw new Error("unstubbed query: " + query.slice(0, 60));
  });
}

const ARGS = {
  search_products: { query: "merino" },
  get_product: { handle_or_id: "merino-tee" },
  check_availability: { handle_or_id: "merino-tee" },
  get_store_policy: { topic: "shipping" },
  quote_shipping_hint: { postcode_or_zone: "2619", weight_grams: 400 },
};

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

// ----- what the agent gets back -----

test("every commerce tool answers the mock store in prose a visitor can be told", async () => {
  useMock();
  stubNetwork(() => {
    throw new Error("the mock store never goes to the network");
  });
  for (const [name, args] of Object.entries(ARGS)) {
    const result = await run(name, args);
    assert.equal(result.isError, undefined, name + " answered, so it is not a failure");
    assert.match(result.body, /source_url: \S/, name + " carries a source");
    assert.match(result.body, /checked_at: \d{4}-\d{2}-\d{2}T/, name + " carries a timestamp");
    assert.match(result.body, /backend: mock \(/, name + " says which store it read");
  }
});

test("search_products respects the limit and can filter to what is in stock", async () => {
  useMock();
  const all = await run("search_products", ARGS.search_products);
  assert.match(all.body, /2 of 2 published matches/);

  const one = await run("search_products", { query: "merino", limit: 1 });
  assert.match(one.body, /1 of 2 published matches/);
  assert.equal(one.body.split("handle:").length - 1, 1, "one product block only");

  const stocked = await run("search_products", { query: "merino", available_only: true });
  assert.match(stocked.body, /1 of 1 published match/);
  assert.match(stocked.body, /Merino Crew Tee/);
  assert.equal(stocked.body.includes("Merino Walking Sock"), false);
  assert.match(stocked.body, /in stock or low stock/);
});

test("get_product states each variant on its own line, price and stock included", async () => {
  useMock();
  const result = await run("get_product", ARGS.get_product);
  assert.match(result.body, /Size M \/ Navy: \$89 AUD, in stock/);
  assert.match(result.body, /Size S \/ Charcoal: \$89 AUD, out of stock/);
  assert.match(result.body, /Size L \/ Navy: \$89 AUD, low stock/);
  const variantLines = result.body.split("\n").filter((line) => /: \$\d/.test(line));
  assert.equal(variantLines.length, 4);
  for (const line of variantLines) {
    assert.match(line.trim(), /^[^:]+: \$[\d.]+ AUD, (in stock|low stock|out of stock|stock not published)$/, line);
  }
  assert.match(result.body, /shipping note: Flat \$9\.50 anywhere in Australia/);
  assert.match(result.body, /updated: +2026-12-19T02:14:00Z/);
  assert.match(result.body, /17\.5 micron merino/);
});

test("a product the store says nothing about reports unknown, never out of stock", async () => {
  useFileCatalogue();
  const product = await run("get_product", { handle_or_id: "canvas-apron" });
  assert.match(product.body, /availability: stock not published/);
  assert.match(product.body, /the standard option: price not published, stock not published/);
  assert.equal(product.isError, undefined);

  const stock = await run("check_availability", { handle_or_id: "canvas-apron" });
  assert.match(stock.body, /is stock not published/);
  assert.equal(stock.body.includes("quantity published"), false);
  assert.match(stock.body, /publishes no quantity/);
});

test("check_availability names the variant and says it holds nothing", async () => {
  useMock();
  const result = await run("check_availability", { handle_or_id: "merino-tee", variant: "Size L / Navy" });
  assert.match(result.body, /merino-tee \/ Size L \/ Navy is low stock/);
  assert.match(result.body, /quantity published: 2/);
  assert.match(result.body, /not a reservation/);

  const missing = await run("check_availability", { handle_or_id: "merino-tee", variant: "Size 10XL" });
  assert.equal(missing.isError, undefined, "a refusal is an answer");
  assert.match(missing.body, /^status: not_found/);
  assert.match(missing.body, /Published variants: Size S \/ Charcoal/);
});

test("get_store_policy returns the shop's own words and refuses a policy it never published", async () => {
  useMock();
  const shipping = await run("get_store_policy", { topic: "shipping" });
  assert.match(shipping.body, /url: +https:\/\/shop\.example\.com\.au\/policies\/shipping-policy/);
  assert.match(shipping.body, /"We post Australia Post from Queanbeyan\./);
  assert.match(shipping.body, /store's own words, not a summary/);

  const warranty = await run("get_store_policy", { topic: "warranty" });
  assert.match(warranty.body, /^status: not_published/);
  assert.match(warranty.body, /refuses here rather than guessing/);
});

test("quote_shipping_hint quotes a published band and hands over when there is no table", async () => {
  useMock();
  const band = await run("quote_shipping_hint", ARGS.quote_shipping_hint);
  assert.match(band.body, /\$14\.50 AUD to Regional NSW/);
  assert.match(band.body, /destination: 2619/);
  assert.match(band.body, /weight: +400 g/);
  assert.match(band.body, /published band, not a live carrier quote/);
  assert.match(band.body, /Rates are for parcels under 5 kg/);

  useFileCatalogue();
  const none = await run("quote_shipping_hint", { postcode_or_zone: "2619" });
  assert.match(none.body, /^status: not_configured/);
  assert.doesNotMatch(none.body, /\$\s?\d/, "a refusal may not contain a price");
  assert.match(none.body, /Ask for the shipping policy with get_store_policy/);
  assert.match(none.body, /do not substitute an estimate/);
});

// ----- the refusals, which are the point of the lane -----

test("with no store configured every tool explains itself and nothing is fetched", async () => {
  cleanCommerceEnv();
  const calls = stubNetwork(() => {
    throw new Error("nothing is configured, so nothing may be fetched");
  });
  for (const [name, args] of Object.entries(ARGS)) {
    const result = await run(name, args);
    assert.equal(result.isError, undefined, name);
    assert.match(result.body, /^status: not_configured/, name);
    assert.match(result.body, /STORE_BACKEND/, name + " says how to configure it");
    assert.match(result.body, /source_url: \(the store published no url/, name);
  }
  assert.equal(calls.length, 0);
});

test("an unreachable store is reported as unreadable, not as an empty shop", async () => {
  cleanCommerceEnv();
  process.env.ECOMMERCE_CATALOGUE_FILE = join(tmp, "gone.json");
  const calls = stubNetwork(() => {
    throw new Error("a file feed has no business making requests");
  });
  const result = await run("search_products", { query: "apron" });
  assert.match(result.body, /^status: unavailable/);
  assert.match(result.body, /could not read the catalogue feed/);
  assert.match(result.body, /nothing here is a statement|will check again/);
  assert.doesNotMatch(result.body, /\$\s?\d/, "no price may appear when nothing could be read");
  assert.equal(calls.length, 0);
});

test("a store that hangs is cut off by the deadline and answered as unavailable", async () => {
  useShopify();
  process.env.ECOMMERCE_HTTP_TIMEOUT_MS = "300";
  stubHangingNetwork();
  const started = Date.now();
  const result = await run("get_product", { handle_or_id: "merino-tee" });
  assert.match(result.body, /^status: unavailable/);
  assert.match(result.body, /will check again/);
  assert.match(result.body, /own deadline fired/, "the abort path must be the one that ended the call");
  assert.doesNotMatch(result.body, /BACKSTOP/);
  assert.ok(Date.now() - started < 1500);
  delete process.env.ECOMMERCE_HTTP_TIMEOUT_MS;
});

test("a private feed address is refused before a single byte is fetched", async () => {
  cleanCommerceEnv();
  process.env.ECOMMERCE_CATALOGUE_URL = "https://169.254.169.254/latest/meta-data/catalogue.json";
  const calls = stubNetwork(() => {
    throw new Error("the metadata address must never be fetched");
  });
  const result = await run("search_products", { query: "x" });
  assert.match(result.body, /^status: blocked/);
  assert.match(result.body, /not a public address/);
  assert.match(result.body, /do not retry the same address/);
  assert.equal(calls.length, 0);
});

test("a Storefront token never reaches the transcript, even when Shopify echoes it back", async () => {
  useShopify();
  stubShopifyEverything({
    products: { errors: [{ message: "Access denied, token " + SHOPIFY_TOKEN + " is not valid" }] },
  });
  const result = await run("search_products", { query: "tee" });
  assert.ok(!result.body.includes(SHOPIFY_TOKEN), "the token reached the transcript");
  assert.match(result.body, /\[redacted\]/, "the scrubber had to work, which is what kept it out");
});

test("a product the shop does not have is refused without a made-up price", async () => {
  useShopify();
  stubShopifyEverything({ products: { data: { products: { nodes: [] } } } });
  const result = await run("get_product", { handle_or_id: "no-such-thing" });
  assert.match(result.body, /^status: not_found/);
  assert.doesNotMatch(result.body, /\$\s?\d/);
  assert.match(result.body, /no such item|has no product/);
});

// ----- Shopify through the tools -----

test("the Shopify answers carry the shop's own price, variant and citation lines", async () => {
  useShopify();
  stubShopifyEverything();
  const product = await run("get_product", { handle_or_id: "merino-tee" });
  assert.equal(product.isError, undefined);
  assert.match(product.body, /price: +\$89 to \$99 AUD/);
  assert.match(product.body, /Size M \/ Navy: \$89 AUD, in stock/);
  assert.match(product.body, /Size L \/ Navy: \$89 AUD, out of stock/);
  assert.match(product.body, /Size XL \/ Navy: \$99 AUD, in stock/);
  assert.match(product.body, /url: +https:\/\/shop\.example\.myshopify\.com\/products\/merino-tee/);
  assert.match(product.body, /shipping note: none published for this item/);

  const policy = await run("get_store_policy", { topic: "shipping" });
  assert.match(policy.body, /Flat \$10 anywhere in Australia\./);

  const shipping = await run("quote_shipping_hint", { postcode_or_zone: "2619" });
  assert.match(shipping.body, /^status: not_configured/);
  assert.match(shipping.body, /ships to: AU, NZ/);
  assert.doesNotMatch(shipping.body, /hint: /);
});

// ----- read-only, structurally -----

test("no commerce tool can write to a store, whatever the store answers", async () => {
  const fixtures = [
    ["mock", useMock],
    ["json file", useFileCatalogue],
  ];
  for (const [label, setup] of fixtures) {
    setup();
    const calls = stubNetwork(() => {
      throw new Error(label + " has no reason to make a request at all");
    });
    for (const tool of ECOMMERCE_TOOLS) {
      await callTool(tool.name, ARGS[tool.name]);
    }
    assert.equal(calls.length, 0, label + " made a request: " + JSON.stringify(calls));
  }

  useShopify();
  const calls = stubShopifyEverything();
  for (const tool of ECOMMERCE_TOOLS) {
    const result = await callTool(tool.name, ARGS[tool.name]);
    assert.equal(result.isError, undefined, tool.name + " should answer, not throw");
  }
  assert.ok(calls.length >= ECOMMERCE_TOOLS.length, "each Shopify tool read the shop");
  for (const call of calls) {
    assert.equal(call.method, "POST", "the Storefront API takes queries by POST, and nothing else");
    assert.match(call.url, new RegExp("^https://" + SHOPIFY_DOMAIN + "/api/[0-9]{4}-[0-9]{2}/graphql\\.json$"));
    assert.match(call.body.query, /^\s*query\b/);
    assert.doesNotMatch(call.body.query, /mutation|cartCreate|checkoutCreate|draftOrder|productCreate|orderCreate/i);
    assert.equal(Object.keys(call.headers).sort().join(","), "content-type,x-shopify-storefront-access-token");
  }
});

test("no commerce tool asks for a customer, an order or a payment", () => {
  const allowed = new Set(["query", "limit", "available_only", "handle_or_id", "variant", "topic", "postcode_or_zone", "weight_grams"]);
  for (const tool of ECOMMERCE_TOOLS) {
    for (const key of Object.keys(tool.inputSchema)) {
      assert.ok(allowed.has(key), tool.name + " takes an unexpected field: " + key);
    }
    assert.doesNotMatch(tool.name + JSON.stringify(Object.keys(tool.inputSchema)), /email|order|address|phone|card|payment|customer|cart|checkout/i);
  }
});

test("the commerce tools declare themselves read-only over MCP and the onboarding tools do not", async () => {
  useMock();
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await createServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  for (const tool of ECOMMERCE_TOOLS) {
    const served = listed.tools.find((t) => t.name === tool.name);
    assert.ok(served, tool.name + " is not served");
    assert.equal(served.annotations.readOnlyHint, true, tool.name + " must announce itself read-only");
    assert.equal(served.annotations.destructiveHint, false, tool.name + " must not look destructive");
    assert.equal(served.annotations.idempotentHint, true, tool.name);
    assert.ok(served.description.length > 60, tool.name + " needs a description for the agent");
    assert.match(served.description, /[Rr]ead-only/);
  }
  for (const tool of TOOLS) {
    assert.equal(listed.tools.find((t) => t.name === tool.name).annotations, undefined, tool.name + " writes, so it claims no read-only badge");
  }

  const called = await client.callTool({ name: "get_store_policy", arguments: { topic: "returns" } });
  assert.match(called.content[0].text, /60 days|source_url:/);
  assert.ok(names.includes("answerhatch_signup"), "the onboarding lane is still served");

  await client.close();
  await server.close();
});

test("commerce tool names do not collide with the onboarding tools", () => {
  const onboarding = new Set(TOOLS.map((t) => t.name));
  for (const tool of ECOMMERCE_TOOLS) {
    assert.equal(onboarding.has(tool.name), false, tool.name + " collides");
  }
  assert.equal(new Set(ECOMMERCE_TOOLS.map((t) => t.name)).size, ECOMMERCE_TOOLS.length);
});

test("a refused question is never reported as a tool failure", async () => {
  useMock();
  const cases = [
    ["search_products", { query: "nothing matches this at all" }],
    ["get_product", { handle_or_id: "nope" }],
    ["check_availability", { handle_or_id: "nope" }],
    ["get_store_policy", { topic: "warranty" }],
    ["quote_shipping_hint", { postcode_or_zone: "0000" }],
  ];
  for (const [name, args] of cases) {
    const result = await run(name, args);
    assert.equal(result.isError, undefined, name);
    assert.match(result.body, /^status: (not_found|not_published|not_configured|unavailable|blocked)/, name + ":\n" + result.body);
    assert.match(result.body, /source_url:/, name);
  }
});
