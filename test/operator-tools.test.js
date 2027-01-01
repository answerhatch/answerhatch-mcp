// Tests for the operator lane.
//
// The console here is a loopback HTTP server that speaks JSON-RPC 2.0 and
// answers exactly what each test tells it to, so the lane is tested against the
// wire contract rather than against a stub of itself: the bearer header, the
// envelope, the tool list, the argument object and the content blocks are all
// checked as they cross the socket. Nothing in this file reaches AnswerHatch,
// and nothing in the lane reaches anything but the URL under test.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { ALL_TOOLS, callTool, createServer } from "../index.js";
import {
  OPERATOR_STATUS_TOOL,
  OperatorBridge,
  getOperatorBridge,
  operatorEnabled,
  operatorEndpoint,
  requestOperatorLaneFromCli,
  resetOperatorBridge,
} from "../operator-tools.js";
import { fetchWithDeadline } from "../ssrf-guard.js";
import { cleanCommerceEnv } from "./store-harness.js";

const TOKEN = "ah_op_9f2c41b7d0e6a5_must_never_appear_in_output";
const TENANT_TOKEN = "ah_tenant_tok_must_never_appear_e1c2d3";

// The tool names the task spec lists for the two scopes, used here as the
// console's answer rather than as anything this package knows about: the point
// of these tests is that the lane serves what it is told and no more.
const ESTATE_TOOLS = [
  {
    name: "get_estate_kpis",
    title: "Estate KPIs",
    description: "Answer rate, refusal rate and active clients across the estate, for the last N days.",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "integer", minimum: 1, maximum: 365, description: "how many days back to count" },
        domain: { type: "string", description: "one client domain, or leave unset for the whole estate" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_clients",
    description: "List the clients on the estate with plan, stage and widget state.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["active", "paused", "all"], description: "which clients to include" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "page size" },
        cursor: { type: "string", description: "cursor from the previous page" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "inspect_client",
    description: "One client in full: plan, domain verification, crawl stage, widget state, recent activity.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "the tenant id" } },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_visitor_questions",
    description: "Questions visitors asked a client's widget, with what it answered and what it refused.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        days: { type: "integer", minimum: 1, maximum: 90, description: "how many days back" },
      },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_activity_events",
    description: "The audit trail: who changed what, when, and from where.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "one client, or unset for the estate" } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "list_enquiries_and_leads",
    description: "Enquiries and leads the widget collected, newest first.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "one client, or unset for the estate" } },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "get_acquisition_summary",
    description: "How a client's visitors arrived, and what they asked once they were there.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "the tenant id" } },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const CONSOLE_WRITE_TOOLS = [
  {
    name: "recrawl_client",
    description: "Queue a fresh crawl for one client.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        pages: { type: "integer", minimum: 1, maximum: 2000, description: "crawl budget" },
      },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "vouch_client_domain",
    description: "Vouch for a client's domain so it need not publish a proof.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "the tenant id" } },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "verify_client_domain",
    description: "Re-check a client's published proof now.",
    inputSchema: {
      type: "object",
      properties: { client_id: { type: "string", description: "the tenant id" } },
      required: ["client_id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "publish_client_faq",
    description: "Publish an FAQ entry into a client's answer set.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        question: { type: "string", description: "the question visitors ask" },
        answer_markdown: { type: "string", description: "the answer, in markdown" },
      },
      required: ["client_id", "question", "answer_markdown"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "set_client_plan",
    description: "Move a client between plans.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        plan: { type: "string", enum: ["starter", "standard", "scale", "government"], description: "the plan to move to" },
      },
      required: ["client_id", "plan"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "grant_client_offer",
    description: "Grant a client a trial or discount offer.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        offer: { type: "string", description: "the offer code the console lists" },
      },
      required: ["client_id", "offer"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "set_widget_paused",
    description: "Pause or resume one client's widget.",
    inputSchema: {
      type: "object",
      properties: {
        client_id: { type: "string", description: "the tenant id" },
        paused: { type: "boolean", description: "true stops the widget answering" },
        reason: { type: "string", description: "why, for the audit trail" },
      },
      required: ["client_id", "paused"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];

// A schema this server cannot read at all, and one that is merely unusual.
const UNREADABLE_SCHEMA_TOOL = {
  name: "mystery_tool",
  description: "A console tool whose argument schema this server cannot parse.",
  inputSchema: { type: "object", properties: { payload: { type: "quantum-state" } } },
};
const UNION_SCHEMA_TOOL = {
  name: "list_notes",
  description: "Internal notes on a client.",
  inputSchema: {
    type: "object",
    properties: {
      since: { anyOf: [{ type: "string", description: "an ISO date" }, { type: "integer", description: "epoch seconds" }] },
      client_id: { type: "string", description: "the tenant id" },
    },
    required: ["client_id"],
  },
};

const READ_TOOL_NAMES = ESTATE_TOOLS.map((t) => t.name);
const WRITE_TOOL_NAMES = CONSOLE_WRITE_TOOLS.map((t) => t.name);

const OPERATOR_ENV = [
  "ANSWERHATCH_OPERATOR_TOKEN",
  "ANSWERHATCH_OPERATOR",
  "ANSWERHATCH_OPERATOR_URL",
  "ANSWERHATCH_OPERATOR_PREFIX",
  "ANSWERHATCH_OPERATOR_TIMEOUT_MS",
  "ANSWERHATCH_ALLOW_LOCAL_OPERATOR",
  "ANSWERHATCH_API_URL",
  "ANSWERHATCH_API",
  "ANSWERHATCH_TOKEN",
];

// Every result this file received, so the last test can check no credential
// value ever reached an agent's transcript.
const transcript = [];
const consoles = [];

const text = (result) => (result.content ?? []).map((block) => block.text ?? "").join("\n");

function record(result) {
  transcript.push(text(result));
  return result;
}

function cleanOperatorEnv() {
  for (const name of OPERATOR_ENV) delete process.env[name];
}

/** Start the mock console on loopback. `serve` installs the answer for every
 * request: a function of the request, returning { status, body | text, hang }.
 * `hang` never answers, which is how the deadline is tested for real. */
async function startConsole() {
  const state = { requests: [], reply: null };
  const server = http.createServer((req, res) => {
    req.on("error", () => {});
    res.on("error", () => {});
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let payload = null;
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = null;
      }
      const entry = {
        method: req.method,
        path: req.url,
        authorization: req.headers.authorization ?? null,
        contentType: req.headers["content-type"] ?? null,
        payload,
        raw,
      };
      state.requests.push(entry);
      const reply = (state.reply ?? (() => ({ status: 500, body: {} })))(entry);
      if (reply.hang) return;
      const headers = { "content-type": reply.contentType ?? "application/json" };
      if (reply.location) headers.location = reply.location;
      res.writeHead(reply.status ?? 200, headers);
      res.end(reply.text !== undefined ? reply.text : JSON.stringify(reply.body ?? {}));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const closed = { done: false };
  const wrapper = {
    url: "http://127.0.0.1:" + server.address().port + "/api/mcp/operator",
    requests: state.requests,
    serve(handler) {
      state.reply = handler;
    },
    async close() {
      if (closed.done) return;
      closed.done = true;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
  consoles.push(wrapper);
  return wrapper;
}

const okResult = (id, result) => ({ status: 200, body: { jsonrpc: "2.0", id, result } });
const serveTools = (tools, meta) => (entry) =>
  okResult(entry.payload.id, { tools, ...(meta ? { _meta: meta } : {}) });
const serveAnswer = (text_, extra = {}) => (entry) =>
  okResult(entry.payload.id, { content: [{ type: "text", text: text_ }], ...extra });

/** Answer the listing with `tools` and every call with `answer`. Most tests
 * care about one call, and without this they would have to sequence the
 * discovery they never meant to be testing. */
const serveCall = (tools, answer) => (entry) =>
  entry.payload.method === "tools/list" ? serveTools(tools)(entry) : answer(entry);

/** Point the lane at a console, with the loopback allowance a developer's
 * ANSWERHATCH_ALLOW_LOCAL_OPERATOR=1 gives them. Reserved names default to the
 * ones index.js holds, so the collision rules tested here are the real ones. */
function useOperator(console_, extra = {}) {
  const { reserved = ALL_TOOLS.map((t) => t.name), ...env } = extra;
  resetOperatorBridge();
  cleanOperatorEnv();
  process.env.ANSWERHATCH_OPERATOR_TOKEN = TOKEN;
  process.env.ANSWERHATCH_OPERATOR_URL = console_.url;
  process.env.ANSWERHATCH_ALLOW_LOCAL_OPERATOR = "1";
  for (const [name, value] of Object.entries(env)) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
  return getOperatorBridge({ reservedNames: reserved });
}

beforeEach(() => {
  resetOperatorBridge();
  cleanOperatorEnv();
  cleanCommerceEnv();
});

after(async () => {
  for (const console_ of consoles) await console_.close();
  cleanOperatorEnv();
  cleanCommerceEnv();
  resetOperatorBridge();
});

// ----- discovery: the token decides the list -----

test("a read-only token is served the read tools the console listed, and no write tool", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS, { scope: "read_only" }));
  const bridge = useOperator(console_);

  const listing = await bridge.listTools();
  assert.equal(listing.ok, true);
  assert.deepEqual(bridge.servedNames(), READ_TOOL_NAMES);
  for (const name of WRITE_TOOL_NAMES) {
    assert.equal(bridge.serves(name), false, name + " is not this token's to serve");
  }
  assert.equal(listing.scope, "read_only", "the scope the console stated is carried through");

  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.match(text(status), /7 served/);
  assert.match(text(status), /read_only/);
  assert.match(text(status), /get_estate_kpis/);
});

test("a read_write token also gets the write tools, and the lane forwards one without applying its own policy", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools([...ESTATE_TOOLS, ...CONSOLE_WRITE_TOOLS], { scope: "read_write" }));
  const bridge = useOperator(console_);
  await bridge.listTools();
  assert.deepEqual(
    bridge.servedNames(),
    [...READ_TOOL_NAMES, ...WRITE_TOOL_NAMES],
    "every tool the console listed is served, in the order it listed them"
  );

  console_.serve(serveAnswer("Widget paused for t-9. Reason: incident INC-41."));
  const result = record(await callTool("set_widget_paused", { client_id: "t-9", paused: true, reason: "INC-41" }));
  assert.equal(result.isError, undefined, "the token is the policy, not this file");
  assert.match(text(result), /Widget paused for t-9/);

  const call = console_.requests.at(-1);
  assert.equal(call.payload.method, "tools/call");
  assert.equal(call.payload.params.name, "set_widget_paused");
  assert.deepEqual(call.payload.params.arguments, { client_id: "t-9", paused: true, reason: "INC-41" });
});

test("every request carries the operator bearer token and nothing else in the way of credentials", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  const bridge = useOperator(console_);
  await bridge.listTools();
  console_.serve(serveAnswer("ok"));
  await callTool("list_clients", { status: "active" });

  assert.equal(console_.requests.length, 2);
  for (const request of console_.requests) {
    assert.equal(request.method, "POST");
    assert.equal(request.path, "/api/mcp/operator");
    assert.equal(request.authorization, "Bearer " + TOKEN);
    assert.equal(request.contentType, "application/json");
    assert.equal(request.payload.jsonrpc, "2.0");
    assert.ok(Number.isInteger(request.payload.id));
    assert.equal(request.raw.includes(TOKEN), false, "the token belongs in the header, not the body");
  }
  assert.equal(console_.requests[0].payload.method, "tools/list");
  assert.equal(console_.requests[0].payload.params, undefined, "tools/list takes no params");
});

test("the tool list is asked for once and then cached for the session", async () => {
  const console_ = await startConsole();
  console_.serve((entry) =>
    entry.payload.method === "tools/list"
      ? serveTools(ESTATE_TOOLS)(entry)
      : serveAnswer("listed")(entry)
  );
  useOperator(console_);
  await callTool("list_clients", {});
  await callTool("inspect_client", { client_id: "t-1" });
  await callTool(OPERATOR_STATUS_TOOL, {});
  const listings = console_.requests.filter((r) => r.payload.method === "tools/list");
  assert.equal(listings.length, 2, "once at startup, once more because the status tool asks again");
  assert.equal(
    console_.requests.filter((r) => r.payload.method === "tools/call").length,
    2,
    "the calls themselves did not re-list"
  );
});

// ----- failures, which are the half an operator actually sees -----

test("a revoked token is refused once, explained once, and not retried on every call", async () => {
  const console_ = await startConsole();
  console_.serve(() => ({ status: 401, body: { error: "token revoked" } }));
  const bridge = useOperator(console_);

  const listing = await bridge.listTools();
  assert.equal(listing.ok, false);
  assert.equal(listing.error.kind, "unauthorized");
  assert.equal(console_.requests.length, 1, "startup asked once");

  const result = record(await callTool("list_clients", {}));
  assert.equal(result.isError, true);
  assert.equal(console_.requests.length, 1, "a refusal is not retried by a call");

  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.match(text(status), /refused this token \(HTTP 401\)/);
  assert.match(text(status), /internal\?view=mcp/);
  assert.match(text(status), /Nothing was read or changed/);
  assert.equal(console_.requests.length, 2, "only the status tool asks again");
  assert.doesNotMatch(text(status), /ah_op_/, "a token problem is described without quoting a token");
});

test("a 403 says what a 403 says, and does not invent a scope explanation", async () => {
  const console_ = await startConsole();
  console_.serve(() => ({ status: 403, body: { error: "scope insufficient" } }));
  const bridge = useOperator(console_);
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "forbidden");
  assert.match(listing.error.message, /HTTP 403/);
  assert.equal(bridge.servedNames().length, 0);
});

test("an endpoint that is not deployed is named as such", async () => {
  const console_ = await startConsole();
  console_.serve(() => ({ status: 404, body: {} }));
  const bridge = useOperator(console_);
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "not_deployed");
  assert.match(listing.error.message, /There is no operator endpoint at/);
  assert.match(listing.error.message, /does not serve MCP yet/);
});

test("a console that is down is a reachability problem, reported with no crash", async () => {
  const console_ = await startConsole();
  const url = console_.url;
  await console_.close();
  resetOperatorBridge();
  cleanOperatorEnv();
  process.env.ANSWERHATCH_OPERATOR_TOKEN = TOKEN;
  process.env.ANSWERHATCH_OPERATOR_URL = url;
  process.env.ANSWERHATCH_ALLOW_LOCAL_OPERATOR = "1";
  const bridge = getOperatorBridge({ reservedNames: [] });

  const listing = await bridge.listTools();
  assert.equal(listing.ok, false);
  assert.equal(listing.error.kind, "unreachable");
  assert.match(listing.error.message, /onboarding and commerce tools are unaffected/);

  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.equal(status.isError, undefined, "the status tool is served precisely so this has somewhere to be said");
  assert.match(text(status), /Could not reach|Cannot reach|resolved/i);
});

test("a console that never answers is cut off by the deadline", async () => {
  const console_ = await startConsole();
  // The listing has to succeed or the tool would never be served at all, and
  // the test would be measuring a refusal instead of a deadline.
  console_.serve((entry) =>
    entry.payload.method === "tools/list" ? serveTools(ESTATE_TOOLS)(entry) : { hang: true }
  );
  useOperator(console_, { ANSWERHATCH_OPERATOR_TIMEOUT_MS: "300" });

  const started = Date.now();
  const result = record(await callTool("get_estate_kpis", { days: 7 }));
  const elapsed = Date.now() - started;
  assert.equal(result.isError, true);
  assert.match(text(result), /did not answer within 300 ms/);
  assert.match(text(result), /neither read nor changed|will check again/);
  assert.ok(elapsed < 2000, "took " + elapsed + " ms, so the deadline is what ended it");
});

test("the deadline timer is cleared, so nothing outlives the call", async () => {
  // This measures the helper, not the process: Node reports neither an
  // AbortSignal.timeout timer nor an ordinary one through
  // getActiveResourcesInfo(), so a handle count would pass either way and prove
  // nothing. Pairing the timers instead is the assertion that can fail.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const ours = new Set();
  const cleared = new Set();
  let signal = null;
  globalThis.setTimeout = (...args) => {
    const timer = realSet(...args);
    // Node's HTTP client arms its own timers in the same window, so the ledger
    // counts only the ones this helper armed. That is what makes the assertion
    // about the deadline rather than about whatever else was running.
    if (String(new Error().stack).includes("fetchWithDeadline")) ours.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    cleared.add(timer);
    return realClear(timer);
  };
  try {
    await fetchWithDeadline(
      "https://deadline.invalid/",
      { method: "POST", body: "{}" },
      {
        timeout: 120,
        fetchImpl: (url, init) => {
          signal = init.signal;
          return new Promise((resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          });
        },
      }
    );
    assert.fail("the deadline should have ended the call");
  } catch (err) {
    assert.match(String(err.message), /deadline of 120 ms/);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
  assert.ok(signal?.aborted, "the call was aborted by the deadline");
  assert.ok(ours.size >= 1, "the deadline created a timer, so this test measured something");
  const leaked = [...ours].filter((timer) => !cleared.has(timer));
  assert.deepEqual(leaked, [], "a deadline timer outlived the call it was guarding");
});

test("a redirect on an authenticated POST is refused, not repeated to the new address", async () => {
  const console_ = await startConsole();
  console_.serve(() => ({ status: 302, location: "http://127.0.0.1:1/api/mcp/operator", body: {} }));
  const bridge = useOperator(console_);
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "redirect");
  assert.match(listing.error.message, /token was not sent again/);
  assert.equal(console_.requests.length, 1, "the POST was not replayed");
});

test("a body that is not a JSON-RPC response is reported as a protocol problem", async () => {
  const console_ = await startConsole();
  console_.serve(() => ({ status: 200, text: "<html><body>AnswerHatch Console</body></html>", contentType: "text/html" }));
  const bridge = useOperator(console_);
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "protocol");
  assert.match(listing.error.message, /not at the console itself/);
});

test("a JSON-RPC error object is reported in the console's own words", async () => {
  const console_ = await startConsole();
  console_.serve(serveCall(ESTATE_TOOLS, () => ({
    status: 200,
    body: { jsonrpc: "2.0", id: 2, error: { code: -32602, message: "no client with that id" } },
  })));
  useOperator(console_);
  const result = record(await callTool("inspect_client", { client_id: "t-none" }));
  assert.equal(result.isError, true);
  assert.match(text(result), /no client with that id/);
  assert.match(text(result), /-32602/);
});

test("asking the status tool twice does not turn the tool list into a list of complaints", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  useOperator(console_);
  await callTool(OPERATOR_STATUS_TOOL, {});
  const second = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.doesNotMatch(text(second), /not served/, "a re-read must not report its own tools as clashes");
  assert.match(text(second), /7 served/);
  assert.equal(getOperatorBridge().servedNames().length, READ_TOOL_NAMES.length);
});

// ----- the guard, which is what makes a pasted URL safe -----

test("a private or metadata address is refused before a byte is sent", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  const blocked = [
    "https://169.254.169.254/api/mcp/operator",
    "https://10.20.30.40/api/mcp/operator",
    "https://192.168.1.10/api/mcp/operator",
    "https://100.64.0.1/api/mcp/operator",
  ];
  for (const url of blocked) {
    const bridge = useOperator(console_, { ANSWERHATCH_OPERATOR_URL: url, ANSWERHATCH_ALLOW_LOCAL_OPERATOR: null });
    const listing = await bridge.listTools();
    assert.equal(listing.error?.kind, "blocked", url + ":\n" + (listing.error?.message ?? "no error"));
    assert.match(listing.error.message, /not a public address/);
    assert.match(listing.error.message, /token was not sent anywhere/);
  }
  assert.equal(console_.requests.length, 0, "the guard refused them all, so nothing reached a socket");
});

test("the loopback allowance relaxes loopback and nothing else", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));

  const localFlagged = useOperator(console_);
  assert.ok((await localFlagged.listTools()).ok, "loopback over plain http is what a developer's box needs");

  const plainHttp = useOperator(console_, { ANSWERHATCH_ALLOW_LOCAL_OPERATOR: null });
  const refused = await plainHttp.listTools();
  assert.equal(refused.error.kind, "blocked");
  assert.match(refused.error.message, /must be https/);

  const linkLocal = useOperator(console_, {
    ANSWERHATCH_OPERATOR_URL: "https://169.254.169.254/api/mcp/operator",
  });
  const stillBlocked = await linkLocal.listTools();
  assert.equal(stillBlocked.error.kind, "blocked");
  assert.match(stillBlocked.error.message, /not a public or loopback address/, "the flag opens loopback, not the metadata address");

  const credentials = useOperator(console_, {
    ANSWERHATCH_OPERATOR_URL: "https://someone:hunter2@api.answerhatch.com/api/mcp/operator",
  });
  assert.match((await credentials.listTools()).error.message, /must not carry credentials/);
});

/** A bridge with the resolver and the transport under the test's control, for
 * the paths whose whole point is that nothing was ever sent. */
function bridgeWithResolver(url, addresses, allowLocal = false) {
  const sent = [];
  const bridge = new OperatorBridge({
    env: {
      ANSWERHATCH_OPERATOR_TOKEN: TOKEN,
      ANSWERHATCH_OPERATOR_URL: url,
      ...(allowLocal ? { ANSWERHATCH_ALLOW_LOCAL_OPERATOR: "1" } : {}),
    },
    lookupImpl: async () => addresses.map((address) => ({ address, family: 4 })),
    fetchImpl: async (requestUrl, init) => {
      sent.push({ url: requestUrl, authorization: init.headers.authorization });
      return {
        status: 200,
        text: async () =>
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "list_clients", description: "d" }] } }),
      };
    },
    log: () => {},
  });
  return { bridge, sent };
}

test("an operator hostname that resolves to a private address is refused", async () => {
  const { bridge, sent } = bridgeWithResolver("https://console.internal.example/api/mcp/operator", ["10.14.0.7"]);
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "blocked");
  assert.match(listing.error.message, /resolves to 10\.14\.0\.7, which is not a public address/);
  assert.equal(sent.length, 0, "the token never left the process");
});

test("a localhost name is only trusted when it really resolves to this machine", async () => {
  const local = bridgeWithResolver("http://localhost:4310/api/mcp/operator", ["127.0.0.1"], true);
  assert.equal((await local.bridge.listTools()).ok, true, "plain http on loopback is the development case");
  assert.equal(local.sent[0].authorization, "Bearer " + TOKEN);

  const publicHost = bridgeWithResolver("http://localhost:4310/api/mcp/operator", ["203.0.113.9"], true);
  const refused = await publicHost.bridge.listTools();
  assert.equal(refused.error.kind, "blocked");
  assert.match(refused.error.message, /plain http and host localhost resolves to 203\.0\.113\.9, which is not loopback/);
  assert.equal(publicHost.sent.length, 0, "no bearer token in the clear to a public address");

  const unflagged = bridgeWithResolver("http://localhost:4310/api/mcp/operator", ["127.0.0.1"]);
  assert.match((await unflagged.bridge.listTools()).error.message, /must be https/, "the flag is what allows loopback http");
});

// ----- coexistence with the two tenant lanes -----

test("with an operator token the process still serves the onboarding and commerce lanes", async () => {
  const console_ = await startConsole();
  // Two odd schemas ride along so the whole tools/list is serialized through
  // the MCP SDK with them in it: a union the conversion has to survive, and one
  // it cannot read at all.
  console_.serve((entry) =>
    entry.payload.method === "tools/list"
      ? serveTools([...ESTATE_TOOLS, UNION_SCHEMA_TOOL, UNREADABLE_SCHEMA_TOOL], { scope: "read_only" })(entry)
      : serveAnswer("listed")(entry)
  );
  useOperator(console_);
  process.env.STORE_BACKEND = "mock";

  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = await createServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  for (const tool of ALL_TOOLS) {
    assert.ok(names.includes(tool.name), tool.name + " is still served");
  }
  for (const name of READ_TOOL_NAMES) assert.ok(names.includes(name), name + " is served too");
  assert.ok(names.includes(OPERATOR_STATUS_TOOL));
  assert.ok(names.includes("list_notes"), "a union schema did not cost the tool its place in the list");
  assert.ok(names.includes("mystery_tool"), "an unreadable schema did not either");
  assert.equal(
    names.filter((n) => WRITE_TOOL_NAMES.includes(n)).length,
    0,
    "a read-only token never sees a write tool"
  );

  const served = listed.tools.find((t) => t.name === "get_estate_kpis");
  assert.equal(served.annotations.readOnlyHint, true, "the console's own annotations survive the trip");
  assert.equal(served.inputSchema.properties.days.maximum, 365, "the agent sees the schema the console published");
  assert.equal(served.inputSchema.properties.days.description, "how many days back to count");
  assert.equal(
    listed.tools.find((t) => t.name === "list_clients").inputSchema.properties.status.enum.join(","),
    "active,paused,all"
  );
  assert.equal(
    listed.tools.find((t) => t.name === "inspect_client").inputSchema.required.join(","),
    "client_id"
  );

  const commerce = await client.callTool({ name: "get_store_policy", arguments: { topic: "returns" } });
  assert.match(commerce.content[0].text, /60 days|source_url:/, "the store answers with the operator token set");
  const operatorCall = await client.callTool({ name: "list_visitor_questions", arguments: { client_id: "t-9" } });
  assert.match(operatorCall.content[0].text, /listed/);
  const status = await client.callTool({ name: OPERATOR_STATUS_TOOL, arguments: {} });
  assert.match(status.content[0].text, /endpoint:/);

  await client.close();
  await server.close();
});

test("without an operator token the process serves exactly the two local lanes and asks the console for nothing", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  resetOperatorBridge();
  cleanOperatorEnv();
  process.env.ANSWERHATCH_TOKEN = TENANT_TOKEN;

  const server = await createServer();
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  await client.close();
  await server.close();

  assert.deepEqual(
    listed.tools.map((t) => t.name).sort(),
    ALL_TOOLS.map((t) => t.name).sort(),
    "no operator tool appears without a token"
  );
  assert.equal(console_.requests.length, 0);
  assert.equal(getOperatorBridge({ reservedNames: [] }), null);
});

test("--operator switches the lane on without a token, and explains itself without bothering the console", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  resetOperatorBridge();
  cleanOperatorEnv();
  process.env.ANSWERHATCH_OPERATOR_URL = console_.url;
  process.env.ANSWERHATCH_ALLOW_LOCAL_OPERATOR = "1";
  requestOperatorLaneFromCli();

  assert.equal(operatorEnabled(), true, "the flag alone is enough to switch the lane on");
  const bridge = getOperatorBridge({ reservedNames: [] });
  const listing = await bridge.listTools();
  assert.equal(listing.error.kind, "no_token");
  assert.equal(console_.requests.length, 0, "no token means no request to refuse");

  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.match(text(status), /No operator token is set/);
  assert.match(text(status), /internal\?view=mcp/);
});

// ----- names: the prefix, and who gets to keep a name -----

test("ANSWERHATCH_OPERATOR_PREFIX renames what is exposed and nothing else", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  useOperator(console_, { ANSWERHATCH_OPERATOR_PREFIX: "operator_" });

  const bridge = getOperatorBridge({ reservedNames: ALL_TOOLS.map((t) => t.name) });
  await bridge.listTools();
  assert.deepEqual(bridge.servedNames(), READ_TOOL_NAMES.map((n) => "operator_" + n));

  console_.serve(serveAnswer("3 clients paused."));
  const result = record(await callTool("operator_list_clients", { status: "paused" }));
  assert.match(text(result), /3 clients paused/);
  assert.equal(
    console_.requests.at(-1).payload.params.name,
    "list_clients",
    "the console is addressed by the name it published"
  );
});

test("a console tool that wants a name another lane holds is refused that name, and says so", async () => {
  const console_ = await startConsole();
  const clash = { name: "search_products", description: "Search every client's catalogue at once." };
  console_.serve(serveTools([...ESTATE_TOOLS, clash]));
  const bridge = useOperator(console_);
  await bridge.listTools();

  assert.equal(bridge.serves("search_products"), false, "the commerce lane keeps its name");
  assert.ok(bridge.servedNames().includes("get_estate_kpis"), "the rest of the list is unaffected");
  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.match(text(status), /not served:.*search_products/);
  assert.match(text(status), /ANSWERHATCH_OPERATOR_PREFIX/);
});

test("with a prefix, that same console tool is served under the prefixed name", async () => {
  const console_ = await startConsole();
  const clash = { name: "search_products", description: "Search every client's catalogue at once." };
  console_.serve(serveTools([clash]));
  const bridge = useOperator(console_, { ANSWERHATCH_OPERATOR_PREFIX: "operator_" });
  await bridge.listTools();
  assert.deepEqual(bridge.servedNames(), ["operator_search_products"]);
});

// ----- what the console sends back, handed over as it arrived -----

test("content blocks and the console's own isError flag come back as they were sent", async () => {
  const console_ = await startConsole();
  console_.serve(serveCall(ESTATE_TOOLS, (entry) =>
    okResult(entry.payload.id, {
      content: [
        { type: "text", text: "Enquiries for t-9, newest first:" },
        { type: "image", data: "cGxhY2Vob2xkZXI=", mimeType: "image/png" },
        { type: "text", text: "2 of 2 shown." },
      ],
      isError: true,
      structuredContent: { count: 2 },
    })
  ));
  useOperator(console_);
  const result = record(await callTool("list_enquiries_and_leads", { client_id: "t-9" }));
  assert.equal(result.isError, true, "the console called it an error, so the agent is told so");
  assert.equal(result.content.length, 3);
  assert.equal(result.content[1].type, "image");
  assert.equal(result.content[1].data, "cGxhY2Vob2xkZXI=");
  assert.deepEqual(result.structuredContent, { count: 2 });
  assert.match(text(result), /newest first/);
});

test("an unreadable argument schema still gets served, with arguments passed straight through", async () => {
  const console_ = await startConsole();
  console_.serve(serveCall([UNREADABLE_SCHEMA_TOOL], serveAnswer("received.")));
  useOperator(console_);

  const args = { payload: { deep: { nested: [1, 2, "three"] } }, unlisted_key: "kept" };
  const result = record(await callTool("mystery_tool", args));
  assert.equal(result.isError, undefined);
  assert.deepEqual(
    console_.requests.at(-1).payload.params.arguments,
    args,
    "a schema this server cannot read must not cost the caller an argument"
  );
  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.match(text(status), /mystery_tool/);
});

test("an unusual but readable schema survives, so the agent sees the arguments the console declared", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools([UNION_SCHEMA_TOOL]));
  useOperator(console_);
  const bridge = getOperatorBridge({ reservedNames: [] });
  const descriptors = await bridge.descriptors();
  const served = descriptors.find((d) => d.name === "list_notes");
  assert.ok(served, "served rather than dropped");
  assert.doesNotMatch(served.description, /could not read its published argument schema/);
});

// ----- configuration -----

test("the endpoint is derived from the configured API base, and an explicit URL wins", () => {
  assert.equal(operatorEndpoint({}), "https://api.answerhatch.com/api/mcp/operator");
  assert.equal(
    operatorEndpoint({ ANSWERHATCH_API_URL: "https://staging.example.com/api/" }),
    "https://staging.example.com/api/api/mcp/operator"
  );
  assert.equal(
    operatorEndpoint({ ANSWERHATCH_API: "https://staging.example.com" }),
    "https://staging.example.com/api/mcp/operator",
    "the variable the rest of the package already reads is honoured"
  );
  assert.equal(
    operatorEndpoint({ ANSWERHATCH_API_URL: "https://staging.example.com", ANSWERHATCH_OPERATOR_URL: "https://console.internal/mcp" }),
    "https://console.internal/mcp"
  );
});

test("a scope the console states is reported, and one it does not state is not invented", async () => {
  const console_ = await startConsole();
  console_.serve(serveTools(ESTATE_TOOLS));
  useOperator(console_);
  const bridge = getOperatorBridge({ reservedNames: [] });
  assert.equal((await bridge.listTools()).scope, "", "nothing was stated, so nothing is claimed");
  const status = record(await callTool(OPERATOR_STATUS_TOOL, {}));
  assert.doesNotMatch(text(status), /scope: +read/);
});

// ----- the last line -----

test("a console answer that echoes a token comes back masked", async () => {
  const console_ = await startConsole();
  console_.serve(serveCall(
    ESTATE_TOOLS,
    serveAnswer("Debug: sent " + TOKEN + " and the tenant token " + TENANT_TOKEN + " on the wire.")
  ));
  useOperator(console_);
  process.env.ANSWERHATCH_TOKEN = TENANT_TOKEN;
  const result = record(await callTool("get_acquisition_summary", { client_id: "t-9" }));
  const body = text(result);
  assert.ok(!body.includes(TOKEN) && !body.includes(TENANT_TOKEN), "a token reached the transcript");
  assert.match(body, /\[redacted\]/, "the scrubber had to work, which is what kept them out");
});

test("no result in this run carried a token value to an agent", () => {
  assert.ok(transcript.length >= 10, "expected the failures and the successes both to be recorded");
  const everything = transcript.join("\n");
  assert.ok(!everything.includes(TOKEN), "operator token leaked into tool output");
  assert.ok(!everything.includes(TENANT_TOKEN), "tenant token leaked into tool output");
});
