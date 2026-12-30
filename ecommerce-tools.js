// The five e-commerce tools an agent sees. They are read-only questions about
// a live store, and they answer in the same voice whether the store answered
// or not: a status the widget can gate on, the facts the store published, and
// a provenance block so every claim keeps its citation.
//
// Nothing in this file can write. There is no cart, no checkout, no order and
// no customer record here, and the input schemas have no field for one.

import { z } from "zod";
import {
  POLICY_TOPICS,
  availabilityWords,
  formatMoney,
  getBackend,
} from "./store-backends.js";

// What the agent may conclude from each refusal. This is the half of honesty
// that has to reach the model rather than sit in a log: a store that could not
// be reached is not a store that has nothing.
const NEXT_STEP = {
  not_found:
    "Say plainly that the store has no such item, and offer only alternatives the store itself named.",
  not_published:
    "Say the store publishes nothing on that point. AnswerHatch refuses here rather than guessing, so do not fill the gap from general knowledge.",
  not_configured:
    "This store cannot answer that question through this server. Tell the visitor where the answer does live, and do not substitute an estimate.",
  unavailable:
    "The store could not be read just now. Nothing here is a statement about the product, the stock or the price. Say you will check again rather than answering from memory.",
  blocked:
    "That feed was refused because it points somewhere this server must not reach. Report the refusal; do not retry the same address.",
};

// Provenance is not decoration: the widget's cite-or-refuse gate and any later
// audit both hang off these lines.
function provenanceLines(result) {
  const lines = [
    "",
    "source_url: " + (result.source_url || "(the store published no url for this)"),
    "checked_at: " + result.checked_at,
  ];
  if (result.data_as_of) lines.push("data_as_of: " + result.data_as_of + " (when the store published it)");
  lines.push("backend: " + result.backend + " (" + result.store + ")");
  return lines;
}

function refusal(result) {
  const lines = ["status: " + result.status, ""];
  if (result.message) lines.push(result.message, "");
  if (result.topic) lines.push("topic: " + result.topic);
  if (result.source_url) lines.push("url: " + result.source_url);
  if (result.ships_to_countries?.length) {
    lines.push("ships to: " + result.ships_to_countries.join(", ") + " (as the store publishes it)");
  }
  lines.push(NEXT_STEP[result.status] || NEXT_STEP.unavailable);
  lines.push(...provenanceLines(result));
  return lines.join("\n");
}

function publishedNote(rate) {
  const money = formatMoney(rate.rate, rate.currency) || "a rate the store published without a number";
  return rate.weight_max_grams ? money + " (up to " + rate.weight_max_grams + " g)" : money;
}

async function searchProducts({ query, limit, available_only }) {
  const result = await getBackend().searchProducts({
    query: query ?? "",
    limit: Number.isInteger(limit) ? limit : 5,
    availableOnly: available_only === true,
  });
  if (result.status !== "ok") return refusal(result);
  const lines = [
    "Catalogue search" + (result.query ? ' for "' + result.query + '"' : "") + ": " +
      result.products.length + " of " + result.matches + " published match" + (result.matches === 1 ? "" : "es") +
      (result.query === "" ? " (no search words given, so these are the first products in the catalogue)" : ""),
    "",
  ];
  result.products.forEach((p, i) => {
    lines.push(
      (i + 1) + ". " + p.title + "  (handle: " + p.handle + ")",
      "   price:        " + (p.price_range || "not published"),
      "   availability: " + availabilityWords(p.availability),
      "   variants:     " + p.variants_summary + " (" + p.variants_count + " published)",
      "   url:          " + (p.url || "(the store published no url)"),
      ""
    );
  });
  if (result.truncated) lines.push("More matches exist: raise limit or narrow the search.", "");
  if (available_only === true) lines.push("Filtered to items the store marks in stock or low stock.", "");
  lines.push(
    "Prices and stock move. Quote one of these only with its url, and call check_availability before promising a size.",
    ...provenanceLines(result)
  );
  return lines.join("\n");
}

async function getProduct({ handle_or_id }) {
  const result = await getBackend().getProduct({ handleOrId: handle_or_id });
  if (result.status !== "ok") return refusal(result);
  const p = result.product;
  const lines = [
    p.title + "  (handle: " + p.handle + ")",
    "  price:        " + (p.price_range || "not published"),
    "  availability: " + availabilityWords(p.availability),
    "  url:          " + (p.url || "(the store published no url)"),
    "  updated:      " + (p.updated_at || "(the store publishes no update date)"),
    "",
    "  description:",
    ...indent(p.description || "(none published)"),
    "",
    "  variants (" + p.variants_count + " published, one line each, read them separately):",
    ...(p.variants.length ? indent(p.variants.join("\n")) : ["    (the store published no variant list)"]),
    "",
    "  shipping note: " + (p.shipping_note || "none published for this item: ask get_store_policy topic=shipping"),
  ];
  lines.push(
    "",
    "Every line above is what the store publishes. Nothing here is inferred, so a variant the store did not list does not exist.",
    ...provenanceLines(result)
  );
  return lines.join("\n");
}

async function checkAvailability({ handle_or_id, variant }) {
  const result = await getBackend().checkAvailability({ handleOrId: handle_or_id, variant });
  if (result.status !== "ok") return refusal(result);
  const lines = [
    "Stock check: " + (result.handle || handle_or_id) + (result.variant ? " / " + result.variant : "") +
      " is " + availabilityWords(result.availability),
  ];
  if (result.quantity !== undefined) lines.push("  quantity published: " + result.quantity);
  if (result.variants_stock?.length) {
    lines.push("", "  per published variant:", ...indent(result.variants_stock.join("\n")));
  }
  lines.push("", "  " + result.quantity_note);
  lines.push(
    "  Held stock is not a reservation: this check reads the shop, it does not hold anything.",
    ...provenanceLines(result)
  );
  return lines.join("\n");
}

async function getStorePolicy({ topic }) {
  const result = await getBackend().getPolicy({ topic });
  if (result.status !== "ok") return refusal(result);
  const lines = [
    "Published " + topic + " policy" + (result.title ? ": " + result.title : ""),
    "",
    "  url:     " + (result.source_url || "(the store published no url)"),
    ...(result.updated_at ? ["  updated: " + result.updated_at] : []),
    "",
    "  excerpt (the store's own words, not a summary):",
    ...indent('"' + result.excerpt + '"'),
  ];
  if (result.excerpt_truncated) {
    lines.push("", "  The published page is longer than this excerpt (" + result.published_length +
      " characters once the markup is stripped): read the url for anything finer.");
  }
  lines.push(
    "",
    "Quote this policy only from the excerpt or the url. If the question is not answered by them, refuse it.",
    ...provenanceLines(result)
  );
  return lines.join("\n");
}

async function quoteShippingHint({ postcode_or_zone, weight_grams }) {
  const result = await getBackend().quoteShippingHint({
    postcodeOrZone: postcode_or_zone,
    weightGrams: Number.isInteger(weight_grams) ? weight_grams : null,
  });
  if (result.status !== "ok") return refusal(result);
  const lines = [
    "Shipping hint from the store's published table: " + result.hint,
    "",
    "  destination: " + result.postcode_or_zone,
  ];
  if (result.weight_grams) lines.push("  weight:      " + result.weight_grams + " g");
  lines.push("  rate:        " + publishedNote(result.shipping));
  if (result.alternatives?.length) {
    lines.push("  other published bands: " + result.alternatives.map(publishedNote).join(", "));
  }
  if (result.note) lines.push("  store note:  " + result.note);
  lines.push(
    "",
    "This is a published band, not a live carrier quote: the firm price is worked out at checkout, so say where it came from.",
    ...provenanceLines(result)
  );
  return lines.join("\n");
}

function indent(text, pad = "    ") {
  return String(text).split("\n").map((line) => pad + line);
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const ECOMMERCE_TOOLS = [
  {
    name: "search_products",
    title: "Search the store catalogue",
    description:
      "Search a store's live catalogue and get concise, structured product summaries: handle, title, price range with " +
      "the currency, availability, a one-line variant summary and the canonical url. Read-only: it changes nothing on " +
      "the store. Use it before answering anything about what a shop sells. Prices and stock move, so quote an item " +
      "with its url and check_availability before promising a size. A status of not_found means the catalogue has no " +
      "match: say so rather than offering something similar.",
    annotations: READ_ONLY,
    inputSchema: {
      query: z.string().describe("plain words to look for, such as \"merino tee\"; empty lists the start of the catalogue"),
      limit: z.number().int().min(1).max(50).default(5).describe("how many products to return, default 5"),
      available_only: z
        .boolean()
        .default(false)
        .describe("only items the store marks in stock or low stock, default false"),
    },
    impl: searchProducts,
  },
  {
    name: "get_product",
    title: "Read one product in full",
    description:
      "Read one product in full, self-contained: description, price range, canonical url, the store's shipping note, " +
      "when the store last updated it, and one explicit line per variant with its own price and stock, such as " +
      "\"Size M / Navy: $89 AUD, in stock\". Read those lines separately, never flattened: two sizes of the same " +
      "product are two answers. Read-only. If the store published nothing for a field, the tool says it published " +
      "nothing: do not fill that gap from general knowledge.",
    annotations: READ_ONLY,
    inputSchema: {
      handle_or_id: z
        .string()
        .describe("the product handle from the store url (myshop.example.com.au/products/HERE) or the store's product id"),
    },
    impl: getProduct,
  },
  {
    name: "check_availability",
    title: "Check live stock",
    description:
      "Check stock now, for the whole product or one variant. Answers in_stock, low_stock, out_of_stock or unknown, and " +
      "gives a quantity only where the store publishes one. Read-only: it reads the shop and holds nothing, so it is not " +
      "a reservation. unknown means the store does not expose stock, which is a different answer to out_of_stock and must " +
      "be reported as such. If a variant name does not exist, the tool lists the published variants instead.",
    annotations: READ_ONLY,
    inputSchema: {
      handle_or_id: z.string().describe("product handle or id, as in get_product"),
      variant: z
        .string()
        .optional()
        .describe("one variant label or sku, such as \"Size M / Navy\"; omit for the product as a whole"),
    },
    impl: checkAvailability,
  },
  {
    name: "get_store_policy",
    title: "Read a published store policy",
    description:
      "Read a store's published policy (shipping, returns, warranty, privacy or terms) with its canonical url and a " +
      "verbatim excerpt. Read-only. not_published means the store has not published that policy, which the widget must " +
      "refuse rather than answer from general consumer law. Quote only what the excerpt or the page says: a policy is " +
      "the one place a paraphrase becomes a promise.",
    annotations: READ_ONLY,
    inputSchema: {
      topic: z.enum(POLICY_TOPICS).describe("which published policy to read"),
    },
    impl: getStorePolicy,
  },
  {
    name: "quote_shipping_hint",
    title: "Quote a published shipping band",
    description:
      "Look up a shipping cost only where the store publishes a deterministic rate table, matched by postcode or zone " +
      "and optionally weight. Read-only. Returns not_configured when the store publishes no such table, which is common " +
      "and is not a failure: in that case give the published shipping policy instead and send the visitor to the cart for " +
      "a firm rate. Never turn a band into a guaranteed cost, and never invent a number.",
    annotations: READ_ONLY,
    inputSchema: {
      postcode_or_zone: z
        .string()
        .describe("destination postcode such as 2619, or a published zone name such as \"Sydney metro\""),
      weight_grams: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("parcel weight in grams, to pick the right band"),
    },
    impl: quoteShippingHint,
  },
];
