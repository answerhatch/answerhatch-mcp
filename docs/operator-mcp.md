# The operator lane

The other two lanes in this package answer questions about one site, with a token that site's owner minted. The operator lane answers questions about the whole estate, and it is the only lane here that can change something: pause a client's widget, vouch a domain, set a plan, publish an FAQ.

It exists because the Management Console is where staff work, and an agent that cannot reach the console can only ever report the problem. So the agent reads the estate and acts on it with the same authority the console gives that person, no more.

The whole design is one rule: **the token decides what this process may see and do, and the package never decides for itself.** There is no list of operator tools in this repository. The list is fetched from the console when the server starts, so a read-only token is served read-only tools, a revoked token is served nothing, and the two cannot drift apart.

This lane talks to `POST /api/mcp/operator`, authenticated with an `ah_op_...` bearer token minted at [answerhatch.com/internal?view=mcp](https://answerhatch.com/internal?view=mcp). It needs an answerhatch-core deployment carrying that route, so check your deployment before concluding the token is at fault for an HTTP 404.

## Two ways to connect

### Streamable HTTP, direct

The console serves MCP itself, so a client that speaks Streamable HTTP does not need this package at all. This is the one to use when the agent only needs the console.

```json
{
  "mcpServers": {
    "answerhatch-console": {
      "type": "http",
      "url": "https://api.answerhatch.com/api/mcp/operator",
      "headers": { "Authorization": "Bearer ${ANSWERHATCH_OPERATOR_TOKEN}" }
    }
  }
}
```

```
claude mcp add --transport http answerhatch-console \
  https://api.answerhatch.com/api/mcp/operator \
  --header "Authorization: Bearer $AH_OP_TOKEN"
```

### stdio, through this package

Use this when the agent wants the console and a tenant's store or onboarding in one process, or when the client only speaks stdio. The package is a thin bridge: it lists what the console lists and forwards calls verbatim.

```json
{
  "mcpServers": {
    "answerhatch": {
      "command": "npx",
      "args": ["-y", "answerhatch-mcp"],
      "env": { "ANSWERHATCH_OPERATOR_TOKEN": "ah_op_..." }
    }
  }
}
```

```
claude mcp add answerhatch -- \
  env ANSWERHATCH_OPERATOR_TOKEN="$AH_OP_TOKEN" npx -y answerhatch-mcp
```

Either way the tools are the console's. A `read_only` token gets the read tools and nothing else; a `read_write` token additionally gets the write tools. What a token may do is set where it is minted, and revoking it takes effect the next time the server starts.

## Configuration

| Variable | Purpose |
|---|---|
| `ANSWERHATCH_OPERATOR_TOKEN` | The `ah_op_...` bearer token. Setting it is what switches the lane on. Secret |
| `ANSWERHATCH_OPERATOR_URL` | Endpoint URL. Default: `/api/mcp/operator` on the configured API base |
| `ANSWERHATCH_OPERATOR_PREFIX` | Prefix for the exposed names, such as `operator_`, when a name is already taken |
| `ANSWERHATCH_OPERATOR` | `1` switches the lane on with no token, so the status tool can say the token is missing. Same as `--operator` |
| `ANSWERHATCH_ALLOW_LOCAL_OPERATOR` | `1` allows a development console on loopback. Development only |
| `ANSWERHATCH_OPERATOR_TIMEOUT_MS` | Deadline for one request. Default 8000, clamped to 250 to 60000 |

The endpoint defaults to the same API base the rest of the package uses, so pointing a session at staging is one variable rather than two: `ANSWERHATCH_OPERATOR_URL` wins if you set it, then `ANSWERHATCH_API_URL`, then `ANSWERHATCH_API`.

## operator_status

One local tool belongs to this lane, and it is served whether or not the console answered. It is the difference between a lane that failed and a lane nobody switched on:

```
You:    why can you not see the clients
Agent:  (operator_status)
        Operator lane
          endpoint:    https://api.answerhatch.com/api/mcp/operator
          token:       set (never shown here)
          tools:       none
          asked:       2026-12-31T04:11:52Z

        The operator endpoint refused this token (HTTP 401). It is expired, revoked,
        or minted for a different environment. Mint a new one at
        https://answerhatch.com/internal?view=mcp and restart this server: the token is
        read from the environment once, at startup. Nothing was read or changed.
```

It re-reads the console's tool list, so a console that was restarting is found again without restarting this process. The tools become callable straight away; the client sees them in its own list after a reconnect.

## Failures are answers, not stack traces

Every problem this lane can hit is reported as one short paragraph saying what was refused and what to change, and every one of them says whether anything was read or changed:

| What happened | What the agent is told |
|---|---|
| 401 or 403 | The token was refused: where to mint a new one, and that a restart is needed |
| 404 | There is no operator endpoint there, so this deployment does not serve MCP yet |
| Redirect | Refused outright: an authenticated POST is not repeated to a redirect target |
| Deadline | The console did not answer in time, so nothing here is a statement about the estate |
| Not JSON-RPC | Likely `ANSWERHATCH_OPERATOR_URL` pointing at the console instead of the MCP endpoint |
| Refused address | The URL was blocked before a byte was sent, so the token went nowhere |

## Guards

The endpoint URL is configuration, and configuration gets treated as hostile input. Every request re-runs the same guard the commerce lane uses: https only, no credentials in the URL, the host resolved first and refused if any record is loopback, private, link-local, carrier-grade NAT, a cloud metadata address or IANA reserved space. The guard runs again on every call rather than once at startup, because the URL came from an environment variable somebody typed.

`ANSWERHATCH_ALLOW_LOCAL_OPERATOR=1` relaxes exactly two things, for a developer pointing the lane at their own machine: loopback may be plain http, and loopback addresses are acceptable. Everything else stays refused, so switching it on cannot open the metadata address or a private range.

Two more, both about the token:

- **The token goes to one URL and nowhere else.** It is sent in the `Authorization` header, never in the request body, and a redirect is refused rather than followed, so no redirect target ever sees it.
- **It is scrubbed from every piece of text that leaves here**, along with the tenant and Shopify tokens, even if a console answer tries to echo it back.

Requests carry a deadline whose timer is cancelled the moment the call settles, so a hung console cannot keep a long-lived stdio server waiting, and nothing is left holding the event loop open on Node 20 or 22.

## Living with the other two lanes

With `ANSWERHATCH_OPERATOR_TOKEN` unset this process serves exactly the onboarding and commerce tools and makes no operator request at all, so the tenant lanes are unaffected by this code being present.

With it set, all three are served together. If the console publishes a tool whose name another lane already holds, that tool is not served, and `operator_status` names it and says to set `ANSWERHATCH_OPERATOR_PREFIX`. The tenant lanes keep their names: the fix for a clash is a prefix, never a stolen name.

## What is never done

- No local policy. This package does not decide which write tools are dangerous; the token's scope does. A tool the console lists is forwarded, including the write ones.
- No invented arguments. Call arguments are forwarded as the caller gave them. A schema this package cannot read is still served, with arguments passed through for the console to validate.
- No credential in any output, log or refusal.
- No second endpoint. One URL per process, and it is the one you configured.

## Development

```
npm test
```

`test/operator-tools.test.js` runs the lane against a local loopback HTTP server that speaks JSON-RPC 2.0 and answers what each test tells it to, so the bearer header, the envelope, the tool list, the argument object and the content blocks are all checked as they cross the socket. Nothing in the suite reaches AnswerHatch or a store.
