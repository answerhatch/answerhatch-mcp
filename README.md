# AnswerHatch MCP

![License: MIT](https://img.shields.io/badge/license-MIT-blue) ![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen) ![MCP](https://img.shields.io/badge/Model_Context_Protocol-server-black)

Put a cite-or-refuse answer box on your docs, from the chat where you already work. Ask your agent to add cited answers to a site and this server does the whole onboarding: register the domain, prove you own it (a DNS record, a file, or a homepage tag, whichever is easiest, and an agent with write access can place the file or tag itself), crawl the pages, and hand back a one-line embed. No dashboard, no operator.

If the site sells something, the same server reads the store live for the facts a crawl goes stale on: price, variants, stock, published policies and shipping bands, cited and timestamped, with a refusal instead of a guess when the shop has not published it. See [Selling something](#selling-something).

If you run AnswerHatch rather than a site on it, one staff token turns the same process into a console you can drive from an agent: estate KPIs, client state, visitor questions and refusals, and the write actions your token allows. It is off until you set that token, so nothing here changes what a tenant's server does. See [Running the estate](#running-the-estate).

## What AnswerHatch is

AnswerHatch answers your visitors from your own published pages, links the source on every answer, and refuses when it has no source. It never invents an API parameter, an endpoint, or a wrong command.

Every "AI on your docs" tool optimises for always answering. For documentation that is the wrong default: a confidently wrong answer is not a bad chat, it is a broken integration and a support ticket. AnswerHatch is built the other way round.

- Cite or refuse. Every answer carries the page it came from, or the widget declines and gives the reason. The refusal is a gate in the request path, not a line in a prompt that can be talked around.
- No third-party model in the path. Your docs and your users' questions are processed on AnswerHatch's own machines. They do not transit OpenAI or any other model API.
- A provenance registry. Every crawled document carries its source URL, the date it was fetched, and its hash, so a reviewer can audit exactly what the widget is allowed to say.

See it refuse a made-up question, live: https://answerhatch.com

## Install

Requires Node 20 or newer.

Claude Code, one line:

```
claude mcp add answerhatch -- npx -y answerhatch-mcp
```

Any MCP client, config form:

```json
{
  "mcpServers": {
    "answerhatch": {
      "command": "npx",
      "args": ["-y", "answerhatch-mcp"]
    }
  }
}
```

From source, to hack on it:

```
git clone https://github.com/answerhatch/answerhatch-mcp
cd answerhatch-mcp
npm install
claude mcp add answerhatch -- node /absolute/path/to/answerhatch-mcp/index.js
```

You need an AnswerHatch account. The agent can create one for you with `answerhatch_signup`, or sign up yourself at https://answerhatch.com (self-serve, with a free trial) and use `answerhatch_login`. For non-interactive use, set `ANSWERHATCH_TOKEN` in the server's environment and skip both.

## Use it

In your agent, just ask:

```
You:    Sign me up and add cited answers to docs.example.com
Agent:  (answerhatch_signup, then answerhatch_create_tenant)
        Account created. Prove control of docs.example.com by any one of a DNS
        record, a file, or a homepage meta tag. You have write access to the
        repo, so I'll drop in the file:
          docs.example.com/.well-known/answerhatch-challenge.txt  ->  ah-verify-...
        (commits the file and deploys)
Agent:  (answerhatch_start_crawl, then polls answerhatch_status)
        Verified by file. Live. Paste this into your site:
          <script async src="https://cdn.answerhatch.com/api/widget.js"
            data-agency="..." data-key="..." data-env="prod"></script>
You:    start a standard subscription
Agent:  (answerhatch_subscribe)
        Open this link to enter your card:
          https://checkout.stripe.com/...
```

The tools enforce the order the API requires (register, prove control, then crawl) and each one tells the agent what to do next, so the agent drives the whole flow without you touching a console. Proof of control takes three forms, so the agent picks the one it can act on: a DNS TXT record, a file at `/.well-known/answerhatch-challenge.txt`, or a `<meta name="answerhatch-verify">` tag on the homepage.

## Selling something

A crawl goes stale on commerce. Price, variants, stock and shipping move daily, sometimes hourly, and a widget quoting last week's crawl is confidently wrong about the one class of fact a shopper acts on. So for a store AnswerHatch keeps two layers. The widget and the readiness audit answer everything the site publishes in prose: sizing, materials, care, the returns page, delivery FAQs. These five tools read the live store when the agent is asked, and cite it.

```
You:    do you still have the merino tee in navy, size M
Agent:  (search_products, then check_availability)
        Yes. Size M in navy is in stock at $89 AUD, and the shop publishes 7 units.
        https://shop.example.com.au/products/merino-tee (checked_at 2026-12-30T13:02:11Z)
You:    what does it cost to post to 2619
Agent:  (quote_shipping_hint)
        $14.50 AUD to Regional NSW for a parcel under 500 g, from the shop's own rate table.
        That is a published band, not a live carrier quote: the firm price is worked out at checkout.
You:    is it covered by a warranty
Agent:  (get_store_policy)
        status: not_published. The shop publishes no warranty policy, so I will not guess at one.
```

The tools are read-only and say so in their MCP annotations, so a client can enforce that rather than trust it. There is no cart, no checkout, no order lookup and no customer record, and the input schemas have no field for one. When a store publishes nothing the answer is `not_published`, `not_found`, `not_configured`, `unavailable` or `blocked`, and a refusal never carries a price, a stock figure or a shipping cost.

Wire one store per server with `STORE_BACKEND=shopify` (plus `SHOPIFY_STORE_DOMAIN` and a read-only `SHOPIFY_STOREFRONT_TOKEN`), `STORE_BACKEND=json` (an HTTPS JSON catalogue, guarded against internal addresses, or a local file), or `STORE_BACKEND=mock` to see the answers offline first. [docs/ecommerce-mcp.md](docs/ecommerce-mcp.md) has the catalogue shape, the status vocabulary, the Shopify limits and why both of them exist.

## Running the estate

AnswerHatch staff work in the Management Console, so an agent that cannot reach it can only report the problem. Set a staff-minted `ah_op_...` token and this same server bridges to the console for the whole estate, over `POST /api/mcp/operator`. The read side answers the questions the console answers; the write side is whatever that token was given, and nothing else.

```
You:    which clients refused more than a fifth of questions this week
Agent:  (get_estate_kpis, then list_clients)
        4 of 61 clients. karabar-merino at 34 percent, mostly sizing, which has
        no published answer. esperance-council at 22 percent.
You:    pause the esperance widget until they fix the scope
Agent:  (set_widget_paused)
        Paused, reason recorded in the audit trail. Resume with paused: false.
```

| Variable | What it does |
|---|---|
| `ANSWERHATCH_OPERATOR_TOKEN` | The `ah_op_` bearer token, minted at [answerhatch.com/internal?view=mcp](https://answerhatch.com/internal?view=mcp). Setting it is what switches the lane on. Secret |
| `ANSWERHATCH_OPERATOR_URL` | Endpoint. Defaults to `/api/mcp/operator` on the configured API base |
| `ANSWERHATCH_OPERATOR_PREFIX` | Prefix the exposed names, such as `operator_`, if a name is already taken by another lane |

```
claude mcp add answerhatch -- env ANSWERHATCH_OPERATOR_TOKEN="$AH_OP_TOKEN" npx -y answerhatch-mcp
```

**The token is the policy.** The tool list is not written in this package: it is fetched from the console when the server starts, so a `read_only` token is served the read tools and no write tool, a revoked token is served nothing, and `operator_status` says which happened and what to change. An `ah_op_` token grants staff authority, so mint it deliberately and revoke it the moment it is not needed. The lane needs a deployment carrying `/api/mcp/operator`, so an HTTP 404 there means the build, not the token.

A client that speaks Streamable HTTP can skip the bridge and connect to `https://api.answerhatch.com/api/mcp/operator` directly. [docs/operator-mcp.md](docs/operator-mcp.md) has both configurations, the guard on the endpoint URL, and every failure the lane can report.

## Tools

### Onboarding

| Tool | What it does |
|---|---|
| `answerhatch_signup` | Create a new account and sign in, so onboarding runs without leaving the agent. Takes an optional `invite_code` while signup is invite-only. Use `answerhatch_login` instead if you already have an account. |
| `answerhatch_login` | Sign in with email and password; holds the bearer token for the session. Skip it if `ANSWERHATCH_TOKEN` is set. |
| `answerhatch_create_tenant` | Register one domain and return three ways to prove control: a DNS TXT record, a well-known file, or a homepage meta tag. Any one is enough. The crawl does not start here. |
| `answerhatch_verify` | Check now whether a published proof is visible and say which method passed. Never starts a crawl, so it is safe to repeat while DNS propagates. |
| `answerhatch_start_crawl` | Start the crawl once one proof is published. If none is visible yet, returns all three options again to retry. |
| `answerhatch_status` | Report lifecycle stage, pages crawled, verification, plan, usage and the readiness gate. When the site is live it returns the embed snippet. |
| `answerhatch_accept_scope` | Accept the topic vocabulary drafted from the crawled site. Run it after you have reviewed the scope. |
| `answerhatch_subscribe` | Start a paid subscription and return a Stripe checkout link. Plans: `starter` and `standard`, monthly or yearly. The card is entered on Stripe's page, never in the agent. |

### Commerce (read-only)

| Tool | What it does |
|---|---|
| `search_products` | Search the store's live catalogue for concise summaries: handle, price range with the currency, availability, a variant summary, the canonical url. `limit` default 5, `available_only` to filter to what the shop marks in stock. |
| `get_product` | One product in full: description, url, the shop's shipping note, when it was last updated, and one explicit line per variant ("Size M / Navy: $89 AUD, in stock") so nothing flattens ambiguously. |
| `check_availability` | Stock now, for the item or one named variant: `in_stock`, `low_stock`, `out_of_stock` or `unknown`, with a quantity only where the shop publishes one. Reads the shop and holds nothing, so it is not a reservation. |
| `get_store_policy` | A published policy (shipping, returns, warranty, privacy, terms) with its canonical url and a verbatim excerpt, or `not_published` when the shop says nothing. |
| `quote_shipping_hint` | A shipping band from a table the shop publishes, matched by postcode or zone and weight. `not_configured` when no such table exists, which is common and not a failure. |


### Operator (staff token)

Served only when `ANSWERHATCH_OPERATOR_TOKEN` is set, and only as the console lists them for that token. Read tools cover the estate and one client: `get_estate_kpis`, `list_clients`, `inspect_client`, `list_visitor_questions`, `list_activity_events`, `list_enquiries_and_leads`, `get_acquisition_summary`. A token with write access additionally gets the actions: `recrawl_client`, `vouch_client_domain`, `verify_client_domain`, `publish_client_faq`, `set_client_plan`, `grant_client_offer`, `set_widget_paused`. Descriptions and argument schemas are the console's, forwarded as published.

| Tool | What it does |
|---|---|
| `operator_status` | What the lane is pointed at, whether the token was accepted, which operator tools it serves and why any were refused, and when it last asked. The first call when an operator tool is missing or an answer comes back empty. |


## Development

```
npm ci
npm test
```

Tests stub `fetch`, so nothing touches the live API. `test/api-contract.json` is a digest of the routes, fields and plan names the AnswerHatch API serves, with the core commit it was read from. `test/contract.test.js` fails if a tool calls a route or sends a field that is not in the digest, so API drift shows up in CI. When the API changes, update the digest and the tool in the same pull request.

The commerce lane is tested separately and stubs both `fetch` and DNS, so no test reaches a store: `test/store-backends.test.js` for the adapters and the URL guards, `test/ecommerce-tools.test.js` for what the agent receives, including the two structural promises (no tool can write, and no tool asks for a customer, an order or a payment).

The operator lane is tested against a real local server rather than a stub: `test/operator-tools.test.js` starts a loopback HTTP server that speaks JSON-RPC 2.0, so the bearer header, the envelope, the discovered tool list, the forwarded arguments and the returned content blocks are all checked as they cross a socket. The 401, 403, 404, redirect, non-JSON and deadline paths are each driven against it, and the address guard is proven the other way: a private or metadata URL is refused with nothing having reached a socket. The last test asserts no token value ever reached an agent's transcript.

## Security

The bearer token lives in memory for the session only. It is never written to disk, never logged, and it is scrubbed from tool output even if an API response tried to echo it back, along with a Shopify Storefront token.

The commerce tools are read-only in code and in their MCP annotations: the only non-GET request they make is Shopify's `graphql.json` query POST, and a query body mentioning mutation is refused before it leaves. A catalogue feed URL is treated as hostile input and refused if it is not https or resolves to anything private, link-local or reserved, on every redirect hop. Outbound calls carry a deadline. See [docs/ecommerce-mcp.md](docs/ecommerce-mcp.md).

The operator lane carries staff authority, so it is held more tightly, not less. An `ah_op_` token is held in memory, sent to one URL, and only in the `Authorization` header, never in a request body. A redirect on that POST is refused rather than followed, so no redirect target ever sees it. The endpoint URL is refused unless it is https and resolves to a publicly routable address, re-checked on every call, and the one relaxation for local development accepts loopback and nothing else private. The token is scrubbed from tool output even if a console answer echoes it back. Which write tools exist at all is decided by the token's scope at [answerhatch.com/internal?view=mcp](https://answerhatch.com/internal?view=mcp), not by this package. See [docs/operator-mcp.md](docs/operator-mcp.md).

## Links

- Product and the live refusal demo: https://answerhatch.com
- Pricing: https://answerhatch.com/pricing

## License

MIT. See [LICENSE](LICENSE).
