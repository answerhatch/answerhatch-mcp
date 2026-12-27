# AnswerHatch MCP

![License: MIT](https://img.shields.io/badge/license-MIT-blue) ![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen) ![MCP](https://img.shields.io/badge/Model_Context_Protocol-server-black)

Put a cite-or-refuse answer box on your docs, from the chat where you already work. Ask your agent to add cited answers to a site and this server does the whole onboarding: register the domain, prove you own it (a DNS record, a file, or a homepage tag, whichever is easiest, and an agent with write access can place the file or tag itself), crawl the pages, and hand back a one-line embed. No dashboard, no operator.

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

## Tools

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

## Development

```
npm ci
npm test
```

Tests stub `fetch`, so nothing touches the live API. `test/api-contract.json` is a digest of the routes, fields and plan names the AnswerHatch API serves, with the core commit it was read from. `test/contract.test.js` fails if a tool calls a route or sends a field that is not in the digest, so API drift shows up in CI. When the API changes, update the digest and the tool in the same pull request.

## Security

The bearer token lives in memory for the session only. It is never written to disk, never logged, and it is scrubbed from tool output even if an API response tried to echo it back.

## Links

- Product and the live refusal demo: https://answerhatch.com
- Pricing: https://answerhatch.com/pricing

## License

MIT. See [LICENSE](LICENSE).
