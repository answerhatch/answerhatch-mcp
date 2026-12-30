# The e-commerce lane

AnswerHatch answers visitors from a site's published pages, links the source on every answer, and refuses when it has no source. That works well for the facts a crawl can hold: how a thing works, what a policy says, which command to run.

Commerce is the exception. Price, variants, stock and shipping move daily, sometimes hourly, and a widget quoting last week's crawl is confidently wrong about the one class of fact a shopper acts on. So the e-commerce lane keeps two layers and gives each the job it is good at.

| Layer | What it answers | How |
|---|---|---|
| Static knowledge layer (widget plus the readiness audit) | Anything the site publishes in prose: sizing guides, fabric and materials, care, the returns policy page, warranty terms, delivery FAQs, store hours, contact | Crawled and indexed by AnswerHatch, cited to the page |
| Read-only MCP agent (this package) | Anything the store holds in a database: is size M in navy in stock, what does it cost today, which zones does this shipping table cover, what does the published returns policy say right now | Read live from the store backend when the agent is asked, cited to the product or policy url with the time it was read |

The split is deliberate. A crawl gives depth and stability and can be audited after the fact. The live agent gives currency and never gets to be creative. Neither layer ever guesses: the widget's cite-or-refuse gate holds for a live answer exactly as it holds for a crawled one, because every tool result carries `source_url` and `checked_at`, and a store that published nothing comes back as a refusal rather than a plausible number.

## The five tools

| Tool | What it answers | When the answer is a refusal |
|---|---|---|
| `search_products` | What the shop sells, with price range, availability and a variant summary | `not_found` when the catalogue has no match |
| `get_product` | One product in full, one explicit line per variant | `not_found` when the handle or id is not published |
| `check_availability` | Stock now, for the item or one variant | `not_found` for a variant the shop does not list; `unknown` stock when the shop exposes no figures |
| `get_store_policy` | A published policy, verbatim, with its url | `not_published` when the shop has not published it |
| `quote_shipping_hint` | A shipping band from a table the shop publishes | `not_configured` when no table exists, `not_found` for a zone or weight outside it |

All five are read-only and say so in their MCP annotations (`readOnlyHint: true`, `destructiveHint: false`), so a client can enforce the policy rather than trust it. There is no cart, no checkout, no order lookup and no customer record, and the input schemas have no field for one.

## The status vocabulary

Every answer carries one of six statuses, and the difference between them is the point:

| Status | Meaning | What the widget may say |
|---|---|---|
| `ok` | The store published it | Quote it, with the url |
| `not_found` | The store published something, and it is not this | Say the store has no such item |
| `not_published` | This store says nothing on the subject | Refuse, and say it publishes nothing on it |
| `not_configured` | This backend cannot answer that question at all | Say where the answer lives instead |
| `unavailable` | The store could not be read just now | Say you will check again; nothing here is a statement about the product |
| `blocked` | The configured address was refused | Report the refusal; do not retry |

`unknown` sits inside `ok` answers for stock, and it is not the same as `out_of_stock`. A shop that publishes no stock figure gets `stock not published`, never a sold-out label, because telling a shopper an item is gone when the shop never said so is the kind of error that costs a sale and a complaint at once.

## Wiring a tenant's store

Pick one backend per MCP server process with `STORE_BACKEND`, or leave it unset and the server reads whichever credentials are present. Nothing is fetched when the server starts, so a store that is down cannot stop the onboarding tools from working.

| Variable | Used by | Notes |
|---|---|---|
| `STORE_BACKEND` | all | `shopify`, `json` or `mock`. Optional: without it the credentials decide |
| `SHOPIFY_STORE_DOMAIN` | shopify | `shop.example.com.au` or the `myshopify.com` host |
| `SHOPIFY_STOREFRONT_TOKEN` | shopify | Storefront channel token. Read-only by construction, so it grants nothing beyond what the shop already publishes. Secret |
| `SHOPIFY_API_VERSION` | shopify | Default `2024-10`. Set it when the shop is on a different version |
| `ECOMMERCE_CATALOGUE_URL` | json | An https JSON feed. Guarded: see *Guards* below |
| `ECOMMERCE_CATALOGUE_FILE` | json | A local file, for a deterministic demo or a build step that exports the catalogue |
| `ECOMMERCE_HTTP_TIMEOUT_MS` | all | Default 8000, clamped to 250 to 60000. Every outbound call carries it |

```
claude mcp add answerhatch -- \
  env STORE_BACKEND=shopify SHOPIFY_STORE_DOMAIN=shop.example.com.au \
  SHOPIFY_STOREFRONT_TOKEN="$AH_STOREFRONT_TOKEN" npx -y answerhatch-mcp
```

### Shopify

Shopify's Storefront API is the only Shopify API worth handing a third party: it reads the catalogue and the published policies, and it cannot touch an order, a cart or a product. The adapter posts query documents to `/graphql.json` only, and `runQuery` refuses anything mentioning `mutation`.

Two honest limits:

- **Shipping rates.** The Storefront API has no published rate table and prices a parcel only inside a checkout session, which is a write. So `quote_shipping_hint` answers `not_configured`, and hands over what the shop does publish (its `shipsToCountries` list, plus the published shipping policy via `get_store_policy`).
- **Warranty.** Shopify publishes shipping, refund, privacy and terms policies, and a warranty is not one of them. A warranty question goes to the crawled pages, where a warranty usually lives as ordinary content anyway.

The GraphQL field shape is written against Shopify's published schema for `2024-10` and the tests stub the transport rather than calling a live shop. If a shop's version disagrees with a field name, every tool answers `unavailable` with Shopify's own error text and a pointer to `SHOPIFY_API_VERSION`. Expect to set it once per shop.

### A generic JSON catalogue

For WooCommerce, Shopify Legacy, a custom store, or a build step that exports the catalogue, point `ECOMMERCE_CATALOGUE_URL` at an https JSON feed in this shape. Everything except `handle`, `title` and `url` is optional, and anything absent is reported as not published rather than filled in.

```json
{
  "store": {
    "name": "Karabar Merino Co",
    "base_url": "https://shop.example.com.au",
    "currency": "AUD",
    "low_stock_threshold": 2,
    "generated_at": "2026-12-28T23:00:00+10:00"
  },
  "products": [
    {
      "handle": "merino-tee",
      "title": "Merino Crew Tee",
      "url": "https://shop.example.com.au/products/merino-tee",
      "description": "17.5 micron merino, knitted in Portugal.",
      "availability": "in_stock",
      "updated_at": "2026-12-19T02:14:00Z",
      "shipping_note": "Flat $9.50 anywhere in Australia, free over $150.",
      "variants": [
        { "label": "Size M / Navy", "sku": "MT-M-NAVY", "price": 89, "currency": "AUD", "availability": "in_stock", "quantity": 7 }
      ]
    }
  ],
  "policies": {
    "shipping": { "url": "https://shop.example.com.au/policies/shipping-policy", "excerpt": "We post Australia Post from Queanbeyan." },
    "returns": { "url": "https://shop.example.com.au/policies/refund-policy", "excerpt": "Return anything unworn within 60 days." }
  },
  "shipping": {
    "note": "Rates are for parcels under 5 kg.",
    "zones": [
      { "zone": "Sydney metro", "postcodes": ["2000-2199"], "bands": [ { "weight_max_grams": 500, "rate": 12.5, "currency": "AUD" } ] }
    ]
  }
}
```

Rules the readers follow, each of them tested:

- `availability` accepts the words a store actually uses (`in_stock`, `available`, `sold out`, `out of stock`, booleans) and anything else is `unknown`.
- A quantity is echoed only if published. A missing quantity is never read as zero, and zero is never read as missing.
- `low_stock` requires `store.low_stock_threshold`. Without it, a quantity only ever says in stock or out of stock, because where "low" starts is the shop's opinion.
- `low_stock_threshold` and `generated_at` are the two fields worth setting: without them the answers stay honest but coarser.
- `excerpt` may be plain text or HTML. Markup is stripped and a long policy is cut at a sentence boundary and marked `excerpt_truncated`, with the published length, so nobody reads an opening paragraph as the whole policy.
- A feed is read once per process. A store that goes away mid-conversation cannot make the answers given earlier in it untrue.

### Guards on a feed URL

The feed URL is text an operator pasted from somewhere, so `ssrf-guard.js` treats it as hostile input: https only, no credentials in the URL, the hostname resolved first and refused if any record is loopback, private, link-local, carrier-grade NAT, a cloud metadata address or IANA reserved space, and redirects followed by this server rather than by `fetch`, with the same address test on every hop. A public host that bounces to `169.254.169.254` is stopped at the second hop, and the private hop is never requested.

`STORE_BACKEND=mock` serves a small fixture store with no network at all, which is also the quickest way to see the answers before wiring a real shop.

## What is never done

- No secret is logged or echoed. A Shopify or AnswerHatch token is scrubbed from tool output even if a response body tries to repeat it, and refusals are worded without the credential that failed.
- No write. The only non-GET request in this lane is Shopify's `graphql.json`, which is a query POST. The test suite drives every tool against every backend and asserts it.
- No invented number. A refusal may not contain a price, a stock figure or a shipping cost, and the tests assert that shape as well as the status.
- No order or customer data. Nothing here is authenticated against an order system, so there is nothing to leak. If a tenant later wants order status, that is a separate, separately authenticated tool, not an extension of these five.

## Development

```
npm test
```

Covers both lanes. The commerce tests stub `fetch` and DNS, so none of them touch a live store: `test/store-backends.test.js` for the adapters and the guards, `test/ecommerce-tools.test.js` for what the agent receives, `test/store-harness.js` for the shared stubs.
