// The store side of the e-commerce lane: one protocol, three backends.
//
// The rule this file exists to enforce is that a store either said something
// or the answer says it does not know. A price, a stock level and a shipping
// cost are only ever echoed back from the store, so "not published" is a
// value in the result rather than an exception, and a backend that cannot
// answer has to say which of the refusal states applies.
//
// Read-only by construction. The only non-GET request in this file is
// Shopify's graphql.json endpoint, which is a query POST, and runQuery
// refuses any query body that mentions mutation.

import { readFileSync } from "node:fs";
import {
  UnsafeUrlError,
  httpFetch,
  readJson,
  safeHttpsGet,
} from "./ssrf-guard.js";

export const DEFAULT_SHOPIFY_API_VERSION = "2024-10";

// The refusal states. Each one is a different sentence to say to the visitor,
// and the widget's cite-or-refuse gate depends on telling them apart: a page
// that is down is not a page that says nothing.
export const STATUS = {
  ok: "ok",
  notFound: "not_found",
  notPublished: "not_published",
  notConfigured: "not_configured",
  unavailable: "unavailable",
  blocked: "blocked",
};

export const POLICY_TOPICS = ["shipping", "returns", "warranty", "privacy", "terms"];

// ----- small shared readers -----

// A store that publishes 89 and 89.5 means different things by it, so keep
// the cents when there are cents and drop them when there are not.
export function formatMoney(amount, currency) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  const text = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
  return "$" + text + (currency ? " " + String(currency).toUpperCase() : "");
}

// Availability is whatever the store published, translated to one of four
// words. `unknown` is the answer when it published nothing, which is why the
// vocabulary has room for it.
export function readAvailability(value) {
  if (typeof value === "boolean") return value ? "in_stock" : "out_of_stock";
  const v = String(value ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (["in_stock", "instock", "available", "available_for_sale", "true", "yes"].includes(v)) return "in_stock";
  if (["low_stock", "lowstock", "low"].includes(v)) return "low_stock";
  if (["out_of_stock", "outofstock", "sold_out", "unavailable", "false", "no"].includes(v)) return "out_of_stock";
  return "unknown";
}

// Quantity is a published fact or it is nothing. No store says "4" and means
// "4 plus whatever the back room has", so blank, non-integer and negative all
// mean "not exposed" rather than zero. Reading a missing figure as 0 would be
// the single easiest way to lie about stock.
export function readQuantity(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (text === "") return null;
  const n = typeof value === "number" ? value : Number(text);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Turning a quantity into low_stock needs a threshold, and the threshold is
// the shop's opinion, not ours, so it only happens when the feed declares one.
export function availabilityFromQuantity(quantity, threshold) {
  if (quantity === null) return "unknown";
  if (quantity === 0) return "out_of_stock";
  if (Number.isInteger(threshold) && threshold >= 1 && quantity <= threshold) return "low_stock";
  return "in_stock";
}

function optionLabel(option, first) {
  const value = String(option?.value ?? "").trim();
  const name = String(option?.name ?? "").trim();
  if (!value) return name;
  return first && name ? name + " " + value : value;
}

// The label has to stand alone in a transcript, so the first option keeps its
// name and the rest are values: "Size M / Navy".
export function variantLabel(variant) {
  if (typeof variant.label === "string" && variant.label.trim()) return variant.label.trim();
  const options = Array.isArray(variant.options) ? variant.options : [];
  const built = options.map((o, i) => optionLabel(o, i === 0)).filter(Boolean).join(" / ");
  if (built) return built;
  const title = String(variant.title ?? "").trim();
  return title && title !== "Default Title" ? title : "";
}

// The four words a visitor may be told, for prose. The field itself always
// carries the enum, so a citation stays machine-checkable.
export function availabilityWords(value) {
  if (value === "in_stock") return "in stock";
  if (value === "low_stock") return "low stock";
  if (value === "out_of_stock") return "out of stock";
  return "stock not published";
}

// One self-contained line per variant: label, price with the currency, stock.
// Joining these into a sentence is what keeps "M" from being read as a price.
export function variantLine(variant) {
  const label = variantLabel(variant) || "the standard option";
  const price = formatMoney(variant.price, variant.currency);
  return label + ": " + (price || "price not published") + ", " + availabilityWords(variant.availability);
}

// Same reasoning without the price: a stock line has to say which variant it
// is on its own.
function variantStockLine(variant) {
  const label = variantLabel(variant) || "the standard option";
  return label + ": " + availabilityWords(variant.availability) +
    (variant.quantity === null ? "" : ", " + variant.quantity + " published");
}

// The compact variant line for a search result: labels only, capped, so a
// four-size product does not push the rest of the list off the screen. Every
// backend renders this the same way, so an agent reading two shops sees one
// shape.
function summarizeLabels(labels, max = 4) {
  if (!labels.length) return "no variants published";
  const shown = labels.slice(0, max);
  return shown.join(", ") + (labels.length > shown.length ? ", +" + (labels.length - shown.length) + " more" : "");
}

// "$89 to $99 AUD", and "$28 AUD" when there is one price, so the currency is
// stated once and never read as part of a number.
function priceRange(product) {
  const { min, max, currency } = product;
  const low = formatMoney(min, null);
  if (low === null) return null;
  const high = formatMoney(max, null);
  const tail = currency ? " " + String(currency).toUpperCase() : "";
  return !high || high === low ? low + tail : low + " to " + high + tail;
}

// Strip markup for a policy excerpt. The result must stay word-for-word what
// the store published, so nothing here paraphrases: tags become spaces and
// the cut lands on a sentence boundary.
function excerptFromHtml(html, maxChars = 600) {
  const text = String(html)
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|table)>/gi, " ")
    // Inline markup goes away without a space, or "days, <b>excluded</b>."
    // comes out as "days, excluded ." and is no longer the store's sentence.
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&rsquo;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= maxChars) return { excerpt: text, truncated: false, published_length: text.length };
  const window = text.slice(0, maxChars);
  const stop = Math.max(window.lastIndexOf(". "), window.lastIndexOf("! "), window.lastIndexOf("? "));
  const cut = stop > 120 ? window.slice(0, stop + 1) : window.trimEnd() + "...";
  return { excerpt: cut, truncated: true, published_length: text.length };
}

// ----- the protocol -----

/**
 * What a store backend owes the tool layer. Every method answers with the same
 * envelope: { status, checked_at, source_url, backend, store, ...payload }.
 *
 * The defaults are refusals on purpose. A backend that has not implemented
 * policies answers "not configured" instead of throwing, so a partial adapter
 * still behaves honestly and the tool layer never has to guess.
 */
export class StoreBackend {
  get kind() {
    return "store";
  }

  get storeName() {
    return "the store";
  }

  /** Which questions this store can answer at all. */
  get capabilities() {
    return { products: true, policies: false, shippingRates: false };
  }

  /** Where the answer came from, for the citation the widget has to carry. */
  get sourceUrl() {
    return null;
  }

  answer(status, extra = {}) {
    const stamp = {
      status,
      checked_at: new Date().toISOString(),
      backend: this.kind,
      store: this.storeName,
    };
    return { ...stamp, ...extra, source_url: extra.source_url ?? this.sourceUrl };
  }

  async searchProducts() {
    return this.answer(STATUS.notConfigured, { message: "this store backend does not offer catalogue search." });
  }

  async getProduct() {
    return this.answer(STATUS.notConfigured, { message: "this store backend does not offer product lookups." });
  }

  async checkAvailability() {
    return this.answer(STATUS.notConfigured, { message: "this store backend does not offer stock checks." });
  }

  async getPolicy() {
    return this.answer(STATUS.notConfigured, { message: "this store backend does not offer published policies." });
  }

  async quoteShippingHint() {
    return this.answer(STATUS.notConfigured, {
      message: "this store publishes no shipping rate table, so no cost can be quoted.",
    });
  }
}

// ----- the fixture catalogue -----

// A small Australian store with every awkward case in it: a variable product,
// a single-priced product with no stock figure, a sold-out product, a policy
// the shop never published, and a shipping table with postcode ranges. It is
// also what `STORE_BACKEND=mock` serves, so the demo runs offline.
export const DEMO_STORE = {
  store: {
    name: "Karabar Merino Co",
    base_url: "https://shop.example.com.au",
    currency: "AUD",
    low_stock_threshold: 2,
    generated_at: "2026-12-28T23:00:00+10:00",
  },
  products: [
    {
      handle: "merino-tee",
      title: "Merino Crew Tee",
      url: "https://shop.example.com.au/products/merino-tee",
      description: "17.5 micron merino, knitted in Portugal. Pre-shrunk.",
      availability: "in_stock",
      updated_at: "2026-12-19T02:14:00Z",
      shipping_note: "Flat $9.50 anywhere in Australia, free over $150.",
      variants: [
        { label: "Size S / Charcoal", price: 89, currency: "AUD", availability: "out_of_stock", quantity: 0 },
        { label: "Size M / Navy", price: 89, currency: "AUD", availability: "in_stock", quantity: 7 },
        { label: "Size L / Navy", price: 89, currency: "AUD", availability: "low_stock", quantity: 2 },
        { label: "Size XL / Charcoal", price: 99, currency: "AUD", availability: "in_stock", quantity: 11 },
      ],
    },
    {
      handle: "merino-sock",
      title: "Merino Walking Sock",
      url: "https://shop.example.com.au/products/merino-sock",
      description: "Reinforced heel and toe.",
      price: 28,
      currency: "AUD",
      updated_at: "2026-12-11T09:02:00Z",
      variants: [{ label: "One size", price: 28, currency: "AUD" }],
    },
    {
      handle: "stockman-cap",
      title: "Stockman Cap",
      url: "https://shop.example.com.au/products/stockman-cap",
      description: "Waxed cotton.",
      availability: "out_of_stock",
      updated_at: "2026-12-02T05:30:00Z",
      variants: [{ label: "One size", price: 74, currency: "AUD", availability: "out_of_stock" }],
    },
  ],
  policies: {
    shipping: {
      url: "https://shop.example.com.au/policies/shipping-policy",
      excerpt: "We post Australia Post from Queanbeyan. Orders placed before 2pm AEST leave the same day.",
    },
    returns: {
      url: "https://shop.example.com.au/policies/refund-policy",
      excerpt: "Return anything unworn within 60 days for a full refund. We pay return postage on faults.",
    },
    terms: {
      url: "https://shop.example.com.au/policies/terms-of-service",
      excerpt: "These terms govern purchases from shop.example.com.au.",
    },
  },
  shipping: {
    note: "Rates are for parcels under 5 kg. Bulky items are quoted.",
    zones: [
      {
        zone: "Sydney metro",
        postcodes: ["2000-2199", "2570-2574"],
        bands: [
          { weight_max_grams: 500, rate: 12.5, currency: "AUD" },
          { weight_max_grams: 5000, rate: 18, currency: "AUD" },
        ],
      },
      {
        zone: "Regional NSW",
        postcodes: ["2200-2599", "2619-2899"],
        bands: [
          { weight_max_grams: 500, rate: 14.5, currency: "AUD" },
          { weight_max_grams: 5000, rate: 21, currency: "AUD" },
        ],
      },
      { zone: "Interstate", bands: [{ weight_max_grams: 5000, rate: 24, currency: "AUD" }] },
    ],
  },
};

// ----- catalogue backends (fixture and generic JSON feed) -----

/**
 * Reads the plain catalogue document described in docs/ecommerce-mcp.md. Both
 * the offline fixture store and the generic JSON feed adapter are this class,
 * so the two cannot drift apart in how they answer.
 */
export class CatalogueBackend extends StoreBackend {
  constructor({ fetchImpl, lookupImpl } = {}) {
    super();
    this.fetchImpl = fetchImpl;
    this.lookupImpl = lookupImpl;
  }

  /** Subclasses return { document, source_url, data_as_of } or
   * { status, message }. A failed load is an answer, never a throw, so an
   * offline feed cannot take the server down. */
  async load() {
    return { status: STATUS.notConfigured, message: "no catalogue document is loaded." };
  }

  async resolved() {
    const loaded = await this.load();
    if (!loaded.document) return { failure: this.answer(loaded.status, { message: loaded.message, source_url: loaded.source_url }) };
    const store = loaded.document.store || {};
    return {
      document: loaded.document,
      store,
      // Every answer from a feed is stamped twice: when we read it, and when
      // the store says it published it.
      provenance: {
        source_url: loaded.source_url ?? this.sourceUrl,
        data_as_of: loaded.data_as_of ?? store.generated_at ?? null,
      },
      threshold: store.low_stock_threshold,
      currency: store.currency,
    };
  }

  get storeName() {
    return this.cachedName || "the store";
  }

  findProducts(document) {
    return Array.isArray(document.products) ? document.products : [];
  }

  // A product is matched by handle or by id, the two things a store URL and a
  // back-office export both carry.
  pickProduct(document, handleOrId) {
    const wanted = String(handleOrId).trim().toLowerCase();
    return (
      this.findProducts(document).find(
        (p) => String(p.handle ?? "").toLowerCase() === wanted || String(p.id ?? "").toLowerCase() === wanted
      ) || null
    );
  }

  variantsOf(product, fallbackCurrency, threshold) {
    const raw = Array.isArray(product.variants) ? product.variants : [];
    return raw.map((v) => {
      const quantity = readQuantity(v.quantity ?? v.available_quantity);
      // Low stock is the shop's call, so it needs the threshold the feed
      // declares; a quantity alone only ever says in stock or out of stock.
      const published = v.availability !== undefined || v.in_stock !== undefined;
      return {
        label: variantLabel(v),
        sku: v.sku ?? null,
        price: typeof v.price === "number" ? v.price : null,
        currency: String(v.currency ?? product.currency ?? fallbackCurrency ?? "").toUpperCase() || null,
        availability: published
          ? readAvailability(v.availability ?? v.in_stock)
          : availabilityFromQuantity(quantity, threshold),
        quantity,
      };
    });
  }

  summary(product, fallbackCurrency, threshold) {
    const variants = this.variantsOf(product, fallbackCurrency, threshold);
    const prices = variants.map((v) => v.price).filter((p) => p !== null);
    const min = prices.length ? Math.min(...prices) : null;
    const max = prices.length ? Math.max(...prices) : null;
    const currency = variants.find((v) => v.currency)?.currency ?? fallbackCurrency ?? null;
    const quantity = readQuantity(product.quantity);
    const availability =
      product.availability !== undefined || product.in_stock !== undefined
        ? readAvailability(product.availability ?? product.in_stock)
        : availabilityFromQuantity(quantity, threshold);
    return {
      handle: product.handle ?? product.id ?? null,
      title: product.title ?? "(untitled)",
      url: product.url ?? null,
      price_range: priceRange({ min: min ?? product.price ?? null, max: max ?? product.price ?? null, currency }),
      currency,
      availability,
      variants_count: variants.length,
      variants_summary: summarizeLabels(variants.map((v) => v.label)),
    };
  }

  async searchProducts({ query = "", limit = 5, availableOnly = false } = {}) {
    const ctx = await this.resolved();
    if (ctx.failure) return ctx.failure;
    const terms = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matches = this.findProducts(ctx.document).filter((p) => {
      if (!terms.length) return true;
      const haystack = [p.title, p.handle, p.description, ...(Array.isArray(p.tags) ? p.tags : [])]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return terms.every((t) => haystack.includes(t));
    });
    let summaries = matches.map((p) => this.summary(p, ctx.currency, ctx.threshold));
    if (availableOnly) summaries = summaries.filter((s) => s.availability === "in_stock" || s.availability === "low_stock");
    const kept = summaries.slice(0, Math.max(1, Math.min(50, limit)));
    if (!kept.length) {
      return this.answer(STATUS.notFound, {
        ...ctx.provenance,
        query: String(query),
        matches: summaries.length,
        message: summaries.length
          ? "nothing in the catalogue is both a match and marked in stock."
          : "no product in the catalogue matches that search.",
      });
    }
    return this.answer(STATUS.ok, {
      ...ctx.provenance,
      query: String(query),
      matches: summaries.length,
      products: kept,
      ...(summaries.length > kept.length ? { truncated: true } : {}),
    });
  }

  async getProduct({ handleOrId }) {
    const ctx = await this.resolved();
    if (ctx.failure) return ctx.failure;
    const product = this.pickProduct(ctx.document, handleOrId);
    if (!product) {
      return this.answer(STATUS.notFound, {
        ...ctx.provenance,
        message: "no product with handle or id \"" + handleOrId + "\" is published in this catalogue.",
      });
    }
    const summary = this.summary(product, ctx.currency, ctx.threshold);
    const variants = this.variantsOf(product, ctx.currency, ctx.threshold);
    return this.answer(STATUS.ok, {
      ...ctx.provenance,
      product: {
        ...summary,
        description: product.description ?? null,
        variants: variants.map(variantLine),
        shipping_note: product.shipping_note ?? null,
        updated_at: product.updated_at ?? null,
      },
    });
  }

  async checkAvailability({ handleOrId, variant }) {
    const ctx = await this.resolved();
    if (ctx.failure) return ctx.failure;
    const product = this.pickProduct(ctx.document, handleOrId);
    if (!product) {
      return this.answer(STATUS.notFound, {
        ...ctx.provenance,
        message: "no product with handle or id \"" + handleOrId + "\" is published in this catalogue.",
      });
    }
    const variants = this.variantsOf(product, ctx.currency, ctx.threshold);
    let chosen = variants;
    let label = null;
    if (variant !== undefined && variant !== null && String(variant).trim() !== "") {
      const wanted = String(variant).trim().toLowerCase();
      chosen = variants.filter(
        (v) => v.label.toLowerCase() === wanted || (v.sku && v.sku.toLowerCase() === wanted)
      );
      if (!chosen.length) {
        return this.answer(STATUS.notFound, {
          ...ctx.provenance,
          message:
            "no variant \"" + variant + "\" on \"" + (product.handle ?? handleOrId) + "\". Published variants: " +
            (variants.map((v) => v.label).join(", ") || "none published"),
        });
      }
      label = chosen[0].label;
    }
    const anyQuantity = chosen.some((v) => v.quantity !== null);
    const availabilities = chosen.map((v) => v.availability);
    const availability =
      availabilities.includes("in_stock") ? "in_stock"
      : availabilities.includes("low_stock") ? "low_stock"
      : availabilities.includes("out_of_stock") && !availabilities.includes("unknown") ? "out_of_stock"
      : "unknown";
    // One unit of stock, one number. Across several variants there is no
    // published total, so the per-variant lines carry the figures instead of a
    // sum the shop never stated.
    const single = chosen.length === 1 ? chosen[0] : null;
    return this.answer(STATUS.ok, {
      ...ctx.provenance,
      handle: product.handle ?? handleOrId,
      ...(label ? { variant: label } : {}),
      availability,
      ...(single && single.quantity !== null ? { quantity: single.quantity } : {}),
      ...(chosen.length > 1 ? { variants_stock: chosen.map(variantStockLine) } : {}),
      quantity_note: anyQuantity
        ? "any figure above is the quantity the store publishes"
        : "the store publishes no quantity for this item, so none is stated",
    });
  }

  async getPolicy({ topic }) {
    const ctx = await this.resolved();
    if (ctx.failure) return ctx.failure;
    const policies = ctx.document.policies || {};
    const entry = policies[topic];
    const url = entry?.url ?? ctx.document.store?.policies_url ?? null;
    if (!entry || (!entry.excerpt && !entry.body && !entry.url)) {
      return this.answer(STATUS.notPublished, {
        ...ctx.provenance,
        source_url: url,
        topic,
        message: "this store publishes no " + topic + " policy that this feed can read.",
      });
    }
    const body = entry.excerpt ?? entry.body ?? "";
    const { excerpt, truncated, published_length } = excerptFromHtml(body, 600);
    return this.answer(STATUS.ok, {
      ...ctx.provenance,
      source_url: url,
      topic,
      title: entry.title ?? null,
      excerpt,
      ...(truncated ? { excerpt_truncated: true, published_length } : {}),
      updated_at: entry.updated_at ?? null,
    });
  }

  async quoteShippingHint({ postcodeOrZone, weightGrams }) {
    const ctx = await this.resolved();
    if (ctx.failure) return ctx.failure;
    const shipping = ctx.document.shipping;
    const zones = Array.isArray(shipping?.zones) ? shipping.zones : [];
    if (!zones.length) {
      return this.answer(STATUS.notConfigured, {
        ...ctx.provenance,
        message:
          "this store publishes no shipping rate table, so no cost can be quoted. " +
          "Ask for the shipping policy with get_store_policy and hand the visitor to the site's checkout for a firm rate.",
      });
    }
    const wanted = String(postcodeOrZone ?? "").trim();
    if (!wanted) {
      return this.answer(STATUS.notConfigured, {
        ...ctx.provenance,
        message: "no postcode or delivery zone was given, so nothing can be matched to the published table.",
      });
    }
    const matches = zones.filter((z) => zoneMatches(z, wanted));
    if (!matches.length) {
      return this.answer(STATUS.notFound, {
        ...ctx.provenance,
        postcode_or_zone: wanted,
        message:
          "\"" + wanted + "\" is not covered by the store's published shipping table. Published zones: " +
          zones.map((z) => z.zone).join(", ") + ".",
      });
    }
    const candidates = [];
    for (const zone of matches) {
      for (const band of Array.isArray(zone.bands) ? zone.bands : []) {
        const max = readQuantity(band.weight_max_grams ?? band.weight_max);
        if (weightGrams !== null && weightGrams !== undefined && max !== null && weightGrams > max) continue;
        const rate = typeof band.rate === "number" ? band.rate : null;
        if (rate === null) continue;
        candidates.push({
          zone: zone.zone,
          rate,
          currency: String(band.currency ?? ctx.document.store?.currency ?? "").toUpperCase() || null,
          weight_max_grams: max,
          label: band.label ?? null,
        });
      }
    }
    if (!candidates.length) {
      return this.answer(STATUS.notFound, {
        ...ctx.provenance,
        postcode_or_zone: wanted,
        ...(weightGrams ? { weight_grams: weightGrams } : {}),
        message:
          "the published shipping table has no band for that zone" +
          (weightGrams ? " at " + weightGrams + " g" : "") + ".",
      });
    }
    candidates.sort((a, b) => a.rate - b.rate);
    const [best, ...rest] = candidates;
    return this.answer(STATUS.ok, {
      ...ctx.provenance,
      postcode_or_zone: wanted,
      ...(weightGrams ? { weight_grams: weightGrams } : {}),
      hint: formatMoney(best.rate, best.currency) + " to " + best.zone,
      shipping: best,
      alternatives: rest,
      note: shipping.note ?? null,
      published_by_store: true,
    });
  }
}

function zoneMatches(zone, wanted) {
  const name = String(zone.zone ?? zone.name ?? "").toLowerCase();
  const postcode = /^\d{3,5}$/.test(wanted.replace(/\s+/g, ""));
  if (postcode) {
    const code = Number(wanted.replace(/\D+/g, ""));
    const specs = Array.isArray(zone.postcodes) ? zone.postcodes : [];
    return specs.some((spec) => {
      const text = String(spec).trim();
      const range = /^(\d{3,5})\s*[-\u2013]\s*(\d{3,5})$/.exec(text);
      if (range) return code >= Number(range[1]) && code <= Number(range[2]);
      return /^\d{3,5}$/.test(text) && Number(text) === code;
    });
  }
  const needle = wanted.toLowerCase();
  return name === needle || name.includes(needle) || needle.includes(name);
}

/** Serves a fixed document with no network at all: the offline demo and the
 * fixture every test runs against. */
export class MockStoreBackend extends CatalogueBackend {
  constructor(document = DEMO_STORE) {
    super();
    this.document = document;
    this.cachedName = document?.store?.name || "the demo store";
  }

  get kind() {
    return "mock";
  }

  get sourceUrl() {
    return this.document?.store?.base_url ?? null;
  }

  async load() {
    return {
      document: this.document,
      source_url: this.sourceUrl,
      data_as_of: this.document?.store?.generated_at ?? null,
    };
  }
}

/**
 * A generic HTTPS JSON catalogue, or a file path for a deterministic local
 * demo. Anything WooCommerce or a custom store can export fits, provided it
 * carries the fields in docs/ecommerce-mcp.md.
 */
export class JsonCatalogueBackend extends CatalogueBackend {
  constructor({ url, filePath, fetchImpl, lookupImpl } = {}) {
    super({ fetchImpl, lookupImpl });
    this.url = url ?? null;
    this.filePath = filePath ?? null;
    this.cachedName = null;
    this.loaded = null;
  }

  static fromEnv(env = process.env, deps = {}) {
    return new JsonCatalogueBackend({
      url: env.ECOMMERCE_CATALOGUE_URL || null,
      filePath: env.ECOMMERCE_CATALOGUE_FILE || null,
      ...deps,
    });
  }

  get kind() {
    return "json";
  }

  get sourceUrl() {
    return this.url || (this.filePath ? "file:" + this.filePath : null);
  }

  // Read once per process: a feed that goes away mid-conversation must not
  // make the widget's earlier citations untrue.
  async load() {
    if (this.loaded) return this.loaded;
    if (!this.url && !this.filePath) {
      return { status: STATUS.notConfigured, message: "no feed is configured: set ECOMMERCE_CATALOGUE_URL or ECOMMERCE_CATALOGUE_FILE." };
    }
    let document = null;
    try {
      if (this.filePath) {
        document = JSON.parse(readFileSync(this.filePath, "utf8"));
      } else {
        const res = await safeHttpsGet(this.url, { fetchImpl: this.fetchImpl, lookupImpl: this.lookupImpl, label: "catalogue feed URL" });
        if (res.status < 200 || res.status >= 300) {
          const outcome = {
            status: STATUS.unavailable,
            source_url: this.url,
            message: "the catalogue feed answered HTTP " + res.status + ", so nothing could be read from it.",
          };
          this.loaded = outcome;
          return outcome;
        }
        const parsed = await readJson(res);
        if (!parsed.ok) {
          const outcome = {
            status: STATUS.unavailable,
            source_url: this.url,
            message: "the catalogue feed answered with something that is not JSON.",
          };
          this.loaded = outcome;
          return outcome;
        }
        document = parsed.data;
      }
    } catch (err) {
      // A feed this server refuses is a different answer from a feed that is
      // simply not there tonight, and the widget words them differently.
      const refused = err instanceof UnsafeUrlError;
      const outcome = {
        status: refused ? STATUS.blocked : STATUS.unavailable,
        source_url: this.url || "file:" + this.filePath,
        message: refused
          ? err.message
          : "could not read the catalogue feed at " + (this.url || this.filePath) + ": " + err.message,
      };
      this.loaded = outcome;
      return outcome;
    }
    if (!document || typeof document !== "object" || !Array.isArray(document.products)) {
      const outcome = {
        status: STATUS.unavailable,
        source_url: this.url || "file:" + this.filePath,
        message: "the catalogue feed carries no products array, so it is not a catalogue this server can read.",
      };
      this.loaded = outcome;
      return outcome;
    }
    this.cachedName = document.store?.name || null;
    this.loaded = {
      document,
      source_url: this.url || "file:" + this.filePath,
      data_as_of: document.store?.generated_at ?? null,
    };
    return this.loaded;
  }
}

// ----- Shopify Storefront adapter -----

const SHOPIFY_POLICY_FIELDS = {
  shipping: "shippingPolicy",
  returns: "refundPolicy",
  privacy: "privacyPolicy",
  terms: "termsOfService",
};

const PRODUCT_FIELDS = `
    handle
    title
    description
    onlineStoreUrl
    publishedAt
    updatedAt
    availableForSale
    totalInventory
    tracksInventory
    priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
    variants(first: 100) {
      nodes {
        title
        id
        sku
        availableForSale
        price { amount currencyCode }
        compareAtPrice { amount currencyCode }
        inventoryQuantity
        inventoryTracker
        selectedOptions { name value }
      }
    }`;

/**
 * Shopify's Storefront API, which is the only Shopify API a shop hands to a
 * third party without write scope: it can read the catalogue and the published
 * policies, and it cannot touch an order, a cart or a product. The channel
 * token is read-only by construction, so there is nothing here to misuse.
 *
 * The GraphQL field shape comes from Shopify's published schema for
 * DEFAULT_SHOPIFY_API_VERSION and is not exercised against a live shop in the
 * tests (they stub the transport). SHOPIFY_API_VERSION is configurable, and a
 * shop that rejects a field answers `unavailable` with Shopify's own words
 * rather than a half-read product.
 */
export class ShopifyStorefrontBackend extends StoreBackend {
  constructor({ domain, accessToken, apiVersion, fetchImpl } = {}) {
    super();
    this.domain = String(domain ?? "").trim();
    this.accessToken = String(accessToken ?? "").trim();
    this.apiVersion = String(apiVersion ?? DEFAULT_SHOPIFY_API_VERSION).trim() || DEFAULT_SHOPIFY_API_VERSION;
    this.fetchImpl = fetchImpl;
  }

  static fromEnv(env = process.env, deps = {}) {
    return new ShopifyStorefrontBackend({
      domain: env.SHOPIFY_STORE_DOMAIN || null,
      accessToken: env.SHOPIFY_STOREFRONT_TOKEN || null,
      apiVersion: env.SHOPIFY_API_VERSION,
      ...deps,
    });
  }

  get kind() {
    return "shopify";
  }

  get storeName() {
    return this.domain || "a Shopify store";
  }

  get capabilities() {
    return { products: true, policies: true, shippingRates: false };
  }

  get sourceUrl() {
    return this.domain ? "https://" + this.domain : null;
  }

  get endpoint() {
    return "https://" + this.domain + "/api/" + this.apiVersion + "/graphql.json";
  }

  /** One door for every Shopify call, so the read-only promise is checkable
   * in one place: query documents only, to this shop's graphql.json only. */
  async runQuery(query, variables = {}) {
    if (!this.domain) {
      return { failure: { status: STATUS.notConfigured, message: "no Shopify shop is configured: set SHOPIFY_STORE_DOMAIN." } };
    }
    if (!this.accessToken) {
      return {
        failure: {
          status: STATUS.notConfigured,
          message:
            "this Shopify shop has no Storefront channel token: set SHOPIFY_STOREFRONT_TOKEN. A Storefront token is read-only, so it grants nothing beyond what is already public on the shop.",
        },
      };
    }
    if (/\bmutation\b/i.test(query)) {
      // Unreachable from the tools, and kept as the seam a reviewer can check.
      throw new UnsafeUrlError("this server sends Shopify queries only, never mutations");
    }
    const url = this.endpoint;
    let res;
    try {
      res = await httpFetch(
        url,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-shopify-storefront-access-token": this.accessToken },
          body: JSON.stringify({ query, variables }),
        },
        { fetchImpl: this.fetchImpl }
      );
    } catch (err) {
      return { failure: { status: STATUS.unavailable, message: "could not reach the Shopify shop at " + this.domain + ": " + err.message } };
    }
    if (res.status === 401 || res.status === 403) {
      return {
        failure: {
          status: STATUS.notConfigured,
          message: "Shopify rejected the Storefront token for " + this.domain + " (HTTP " + res.status + "). Check the token belongs to an active sales channel.",
        },
      };
    }
    const parsed = await readJson(res);
    if (!parsed.ok) {
      return { failure: { status: STATUS.unavailable, message: "Shopify answered with something that is not JSON (HTTP " + res.status + ")." } };
    }
    const payload = parsed.data && typeof parsed.data === "object" ? parsed.data : {};
    if (Array.isArray(payload.errors) && payload.errors.length) {
      const first = payload.errors[0];
      const text = typeof first === "string" ? first : first.message || first.debugMessage || "unknown error";
      return {
        failure: {
          status: STATUS.unavailable,
          message:
            "Shopify rejected the query for " + this.domain + ": " + text + ". The shop's API version may differ from " +
            this.apiVersion + ", which SHOPIFY_API_VERSION can change.",
        },
      };
    }
    return { data: payload.data || {} };
  }

  parseProduct(node, index = 0) {
    if (!node) return null;
    const range = node.priceRangeV2 || node.priceRange || {};
    const money = (entry) => (entry && typeof entry.amount === "string" ? Number(entry.amount) : null);
    const currencyOf = (entry) => (entry?.currencyCode ? String(entry.currencyCode).toUpperCase() : null);
    const variants = (Array.isArray(node.variants?.nodes) ? node.variants.nodes : []).map((v) => {
      // Shopify only means anything by inventoryQuantity when the variant is
      // actually inventory tracked, so an untracked variant reports no number.
      const tracked = v.inventoryTracker === "ecommerce" || v.inventoryTracker === "shop";
      const quantity = tracked ? readQuantity(v.inventoryQuantity) : null;
      return {
        label: variantLabel({ options: v.selectedOptions, title: v.title }),
        sku: v.sku ?? null,
        price: money(v.price),
        currency: currencyOf(v.price),
        availability: readAvailability(v.availableForSale),
        quantity,
      };
    });
    const prices = variants.map((v) => v.price).filter((p) => p !== null);
    const currency = currencyOf(range.minVariantPrice) || variants.find((v) => v.currency)?.currency || null;
    const quantity = node.tracksInventory === false ? null : readQuantity(node.totalInventory);
    return {
      handle: node.handle ?? null,
      title: node.title ?? "(untitled)",
      url: node.onlineStoreUrl || (this.domain && node.handle ? this.sourceUrl + "/products/" + node.handle : null),
      price_range: priceRange({
        min: money(range.minVariantPrice) ?? (prices.length ? Math.min(...prices) : null),
        max: money(range.maxVariantPrice) ?? (prices.length ? Math.max(...prices) : null),
        currency,
      }),
      currency,
      availability: readAvailability(node.availableForSale ?? (node.availability && node.availability.available)),
      variants_count: variants.length,
      variants: variants.map(variantLine),
      variant_labels: variants.map((v) => v.label),
      description: node.description || node.descriptionHtml || null,
      updated_at: node.updatedAt ?? node.publishedAt ?? null,
      quantity,
    };
  }

  async findProductNode(handleOrId) {
    const wanted = String(handleOrId).trim();
    // A numeric id becomes a Shopify global id; anything else is a handle, and
    // both go through documented query arguments rather than a hand-built node
    // path.
    if (/^\d+$/.test(wanted)) {
      const { data, failure } = await this.runQuery(
        "query($id: ID!) { node(id: $id) { ... on Product {" + PRODUCT_FIELDS + " } } }",
        { id: "gid://shopify/Product/" + wanted }
      );
      if (failure) return { failure };
      return { node: data.node && data.node.__typename === "Product" ? data.node : data.node };
    }
    // The handle travels as a GraphQL variable, where it stays data and
    // cannot reach the query document, so it is passed through untouched.
    const { data, failure } = await this.runQuery(
      "query($q: String!) { products(first: 1, query: $q) { nodes {" + PRODUCT_FIELDS + " } } }",
      { q: "handle:" + wanted }
    );
    if (failure) return { failure };
    return { node: data.products?.nodes?.[0] ?? null };
  }

  async searchProducts({ query = "", limit = 5, availableOnly = false } = {}) {
    const trimmed = String(query).trim().slice(0, 200);
    // The availability filter runs here rather than in Shopify's `query`
    // string, because the filter key differs across API versions and this
    // server does not guess at API parameters.
    const { data, failure } = await this.runQuery(
      "query($q: String!, $first: Int!) { products(first: $first, query: $q, sortKey: RELEVANCE) { nodes {" +
        PRODUCT_FIELDS +
        " } } }",
      { q: trimmed, first: Math.max(1, Math.min(25, Math.ceil(limit * 3))) }
    );
    if (failure) return this.answer(failure.status, { message: failure.message });
    let nodes = Array.isArray(data.products?.nodes) ? data.products.nodes : [];
    let products = nodes.map((n) => this.parseProduct(n));
    if (availableOnly) products = products.filter((p) => p.availability === "in_stock" || p.availability === "low_stock");
    const kept = products.slice(0, Math.max(1, Math.min(25, limit)));
    if (!kept.length) {
      return this.answer(STATUS.notFound, {
        source_url: trimmed ? this.sourceUrl + "/search?q=" + encodeURIComponent(trimmed) : this.sourceUrl,
        query: trimmed,
        message: trimmed
          ? "this shop's catalogue has no product matching \"" + trimmed + "\"" + (availableOnly ? " that is also in stock" : "") + "."
          : "this shop's catalogue returned no products.",
      });
    }
    return this.answer(STATUS.ok, {
      source_url: trimmed ? this.sourceUrl + "/search?q=" + encodeURIComponent(trimmed) : this.sourceUrl,
      data_as_of: kept.map((p) => p.updated_at).filter(Boolean).sort().pop() ?? null,
      query: trimmed,
      matches: products.length,
      products: kept.map((p) => ({
        handle: p.handle,
        title: p.title,
        url: p.url,
        price_range: p.price_range,
        currency: p.currency,
        availability: p.availability,
        variants_count: p.variants_count,
        variants_summary: summarizeLabels(p.variant_labels),
      })),
    });
  }

  async getProduct({ handleOrId }) {
    const { node, failure } = await this.findProductNode(handleOrId);
    if (failure) return this.answer(failure.status, { message: failure.message });
    const product = this.parseProduct(node);
    if (!product) {
      return this.answer(STATUS.notFound, { message: "this shop has no product with handle or id \"" + handleOrId + "\"." });
    }
    return this.answer(STATUS.ok, {
      source_url: product.url,
      data_as_of: product.updated_at,
      product: {
        handle: product.handle,
        title: product.title,
        url: product.url,
        price_range: product.price_range,
        currency: product.currency,
        availability: product.availability,
        variants_count: product.variants_count,
        description: product.description,
        variants: product.variants,
        // Shopify has no per-product shipping note, so the honest answer is
        // that the shop publishes none, and the shipping policy is the next
        // question to ask.
        shipping_note: null,
        updated_at: product.updated_at,
      },
    });
  }

  async checkAvailability({ handleOrId, variant }) {
    const { node, failure } = await this.findProductNode(handleOrId);
    if (failure) return this.answer(failure.status, { message: failure.message });
    const product = this.parseProduct(node);
    if (!product) {
      return this.answer(STATUS.notFound, { message: "this shop has no product with handle or id \"" + handleOrId + "\"." });
    }
    const source = { source_url: product.url, data_as_of: product.updated_at };
    const rawVariants = Array.isArray(node.variants?.nodes) ? node.variants.nodes : [];
    const wanted = variant === undefined || variant === null || String(variant).trim() === "" ? null : String(variant).trim().toLowerCase();
    let chosen = rawVariants;
    let label = null;
    if (wanted) {
      chosen = rawVariants.filter((v) => {
        const line = variantLabel({ options: v.selectedOptions, title: v.title }).toLowerCase();
        return line === wanted || String(v.sku ?? "").toLowerCase() === wanted;
      });
      if (!chosen.length) {
        const published = rawVariants.map((v) => variantLabel({ options: v.selectedOptions, title: v.title }));
        return this.answer(STATUS.notFound, {
          ...source,
          message: "no variant \"" + variant + "\" on \"" + (product.handle ?? handleOrId) + "\". Published variants: " + (published.join(", ") || "none published"),
        });
      }
      label = variantLabel({ options: chosen[0].selectedOptions, title: chosen[0].title });
    }
    const availabilities = chosen.map((v) => readAvailability(v.availableForSale));
    const availability =
      availabilities.includes("in_stock") ? "in_stock"
      : availabilities.includes("unknown") ? "unknown"
      : availabilities.includes("low_stock") ? "low_stock"
      : "out_of_stock";
    // No variant nodes at all: quote the product-level flag rather than let an
    // empty list read as sold out.
    if (!chosen.length) {
      return this.answer(STATUS.ok, {
        ...source,
        handle: product.handle ?? handleOrId,
        availability: product.availability,
        quantity_note: "the shop published no variant list for this product, so the product-level availability is what is quoted",
      });
    }
    const quantities = chosen
      .filter((v) => v.inventoryTracker === "ecommerce" || v.inventoryTracker === "shop")
      .map((v) => readQuantity(v.inventoryQuantity))
      .filter((q) => q !== null);
    const lines = chosen.map((v) => {
      const tracked = v.inventoryTracker === "ecommerce" || v.inventoryTracker === "shop";
      const quantity = tracked ? readQuantity(v.inventoryQuantity) : null;
      return variantStockLine({
        label: variantLabel({ options: v.selectedOptions, title: v.title }),
        availability: readAvailability(v.availableForSale),
        quantity,
      });
    });
    const single = chosen.length === 1 ? chosen[0] : null;
    const singleQuantity = single && (single.inventoryTracker === "ecommerce" || single.inventoryTracker === "shop")
      ? readQuantity(single.inventoryQuantity)
      : null;
    return this.answer(STATUS.ok, {
      ...source,
      handle: product.handle ?? handleOrId,
      ...(label ? { variant: label } : {}),
      availability,
      ...(singleQuantity !== null ? { quantity: singleQuantity } : {}),
      ...(chosen.length > 1 ? { variants_stock: lines } : {}),
      quantity_note: quantities.length
        ? "any figure above is the quantity the store publishes"
        : "Shopify reports this item as not inventory tracked, so no quantity is stated",
    });
  }

  async getPolicy({ topic }) {
    const field = SHOPIFY_POLICY_FIELDS[topic];
    if (!field) {
      // Shopify publishes four policies and a warranty is not one of them, so
      // a warranty question has an honest answer rather than a substitute.
      return this.answer(STATUS.notPublished, {
        topic,
        message:
          "Shopify publishes shipping, refund, privacy and terms policies, and \"" + topic + "\" is not one of them. " +
          "If this shop sells a warranty, it lives on an ordinary page that the AnswerHatch crawl already indexes.",
      });
    }
    const { data, failure } = await this.runQuery(
      "query { shop { name " + field + " { id title body url } } }"
    );
    if (failure) return this.answer(failure.status, { topic, message: failure.message });
    const policy = data.shop?.[field];
    if (!policy || (!policy.body && !policy.url)) {
      return this.answer(STATUS.notPublished, {
        topic,
        message: "this shop has not published a " + topic + " policy.",
      });
    }
    const { excerpt, truncated, published_length } = excerptFromHtml(policy.body || "", 600);
    return this.answer(STATUS.ok, {
      source_url: policy.url || this.sourceUrl,
      topic,
      title: policy.title ?? null,
      ...(policy.body ? { excerpt } : {}),
      ...(truncated ? { excerpt_truncated: true, published_length } : {}),
    });
  }

  async quoteShippingHint({ postcodeOrZone }) {
    // The Storefront API has no published rate table and no way to price a
    // parcel without a cart in a checkout session, which is a write to the
    // shop. So this refuses, and hands over what the shop does publish.
    const { data } = await this.runQuery("query { shop { shipsToCountries } }");
    const countries = Array.isArray(data?.shop?.shipsToCountries) ? data.shop.shipsToCountries : null;
    const wanted = String(postcodeOrZone ?? "").trim();
    return this.answer(STATUS.notConfigured, {
      source_url: this.sourceUrl,
      ...(wanted ? { postcode_or_zone: wanted } : {}),
      ...(countries ? { ships_to_countries: countries } : {}),
      message:
        "this Shopify shop publishes no shipping rate table this server can read, so no cost is quoted. " +
        "Shopify prices a parcel at checkout only. Ask for the published policy with get_store_policy topic=shipping, " +
        "and send the visitor to the cart for a firm rate.",
    });
  }
}

// ----- which backend is in play -----

/** Every method refuses, with the same envelope. A tenant with no store wired
 * up gets a plain sentence, not a stack trace at import time. */
export class NotConfiguredBackend extends StoreBackend {
  get kind() {
    return "none";
  }

  get storeName() {
    return "no store";
  }

  async searchProducts() {
    return this.answer(STATUS.notConfigured, {
      message: "no store backend is configured. Set STORE_BACKEND to shopify, json or mock, or set SHOPIFY_STORE_DOMAIN or ECOMMERCE_CATALOGUE_URL.",
    });
  }

  async getProduct() {
    return this.searchProducts();
  }

  async checkAvailability() {
    return this.searchProducts();
  }

  async getPolicy() {
    return this.searchProducts();
  }

  async quoteShippingHint() {
    return this.searchProducts();
  }
}

/** A name the operator typed that this build does not have, answered as a
 * refusal rather than a crash on start. */
export class UnknownBackend extends StoreBackend {
  constructor(name) {
    super();
    this.name = name;
  }

  get kind() {
    return "unknown";
  }

  get storeName() {
    return "no store";
  }

  async refuse() {
    return this.answer(STATUS.notConfigured, {
      message: "STORE_BACKEND \"" + this.name + "\" is not a store backend this server knows (shopify, json, mock).",
    });
  }

  async searchProducts() {
    return this.refuse();
  }

  async getProduct() {
    return this.refuse();
  }

  async checkAvailability() {
    return this.refuse();
  }

  async getPolicy() {
    return this.refuse();
  }

  async quoteShippingHint() {
    return this.refuse();
  }
}

/** Pick the store from the environment. Nothing is fetched here, so starting
 * the server never depends on a store being reachable. */
export function resolveBackend(env = process.env, deps = {}) {
  const kind = String(env.STORE_BACKEND ?? "").trim().toLowerCase();
  if (kind === "mock") return new MockStoreBackend();
  if (kind === "shopify") return ShopifyStorefrontBackend.fromEnv(env, deps);
  if (kind === "json") return JsonCatalogueBackend.fromEnv(env, deps);
  if (kind) return new UnknownBackend(kind);
  if (env.SHOPIFY_STORE_DOMAIN) return ShopifyStorefrontBackend.fromEnv(env, deps);
  if (env.ECOMMERCE_CATALOGUE_URL || env.ECOMMERCE_CATALOGUE_FILE) return JsonCatalogueBackend.fromEnv(env, deps);
  return new NotConfiguredBackend();
}

let backend = null;

/** The one backend for this stdio session. Built lazily so importing this
 * module cannot touch the network or fail on a missing credential. */
export function getBackend() {
  if (!backend) backend = resolveBackend();
  return backend;
}

/** Forget the chosen backend. Exported for tests and for a config change. */
export function resetStoreBackend() {
  backend = null;
}
