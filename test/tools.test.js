// Tool-level tests for answerhatch-mcp. global fetch is stubbed, so nothing
// here touches the live API. Every tool result is pushed onto `transcript`,
// and the last test asserts no token value ever reached it.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { callTool, createServer, resetSession, TOOLS, ALL_TOOLS } from "../index.js";

const API = "https://api.test.local";
const SESSION_TOKEN = "sess_tok_must_not_appear_a1b2c3";
const ENV_TOKEN = "env_tok_must_not_appear_d4e5f6";
const VERIFY_VALUE = "ah-verify-7c1e9d";

const transcript = [];
const realFetch = global.fetch;

/** Stub global fetch with a {"METHOD /path": {status, body}} table and
 * return the list of requests it saw. */
function stubFetch(routes) {
  const calls = [];
  global.fetch = async (url, init = {}) => {
    const key = init.method + " " + new URL(url).pathname;
    calls.push({
      url,
      key,
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    const route = routes[key];
    if (!route) throw new Error("unstubbed request: " + key);
    return { status: route.status, json: async () => route.body };
  };
  return calls;
}

/** Call a tool and record its text, so the leak test sees everything. */
async function run(name, args) {
  const result = await callTool(name, args);
  transcript.push(result.content[0].text);
  return result;
}

const text = (result) => result.content[0].text;

beforeEach(() => {
  resetSession();
  delete process.env.ANSWERHATCH_TOKEN;
  process.env.ANSWERHATCH_API = API;
  global.fetch = async () => {
    throw new Error("fetch called before the test stubbed it");
  };
});

after(() => {
  global.fetch = realFetch;
  delete process.env.ANSWERHATCH_API;
});

test("login stores the token and never echoes it", async () => {
  const calls = stubFetch({
    "POST /api/v1/login": { status: 200, body: { token: SESSION_TOKEN } },
    "POST /api/v1/tenants": {
      status: 200,
      body: {
        tenant_id: "t-101",
        verify: { record: "_answerhatch.example.com", type: "TXT", value: VERIFY_VALUE },
        next: "add the TXT record then POST /api/v1/tenants/t-101/crawl",
      },
    },
  });

  const result = await run("answerhatch_login", {
    email: "ops@example.com",
    password: "hunter2-correct-horse",
  });
  assert.equal(result.isError, undefined);
  assert.match(text(result), /Signed in as ops@example\.com/);
  assert.ok(!text(result).includes(SESSION_TOKEN));
  assert.ok(!text(result).includes("hunter2-correct-horse"));
  assert.deepEqual(calls[0].body, {
    email: "ops@example.com",
    password: "hunter2-correct-horse",
  });

  // The stored token is what authorises the next call.
  await run("answerhatch_create_tenant", { domain: "example.com" });
  assert.equal(calls[1].headers.authorization, "Bearer " + SESSION_TOKEN);
});

test("login failure returns the API error string", async () => {
  stubFetch({
    "POST /api/v1/login": { status: 401, body: { error: "wrong email or password" } },
  });
  const result = await run("answerhatch_login", {
    email: "ops@example.com",
    password: "wrong",
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), "wrong email or password");
});

test("signup creates the account, signs in, and never echoes the password", async () => {
  const calls = stubFetch({
    "POST /api/v1/signup": { status: 200, body: { ok: true } },
    "POST /api/v1/login": { status: 200, body: { token: SESSION_TOKEN } },
    "POST /api/v1/tenants": {
      status: 200,
      body: { tenant_id: "t-1", verify: { record: "_answerhatch.example.com", type: "TXT", value: VERIFY_VALUE } },
    },
  });
  const result = await run("answerhatch_signup", {
    email: "new@example.com",
    password: "correct-horse-battery",
  });
  assert.equal(result.isError, undefined);
  assert.match(text(result), /Account created for new@example\.com/);
  assert.ok(!text(result).includes("correct-horse-battery"));
  assert.ok(!text(result).includes(SESSION_TOKEN));
  assert.equal(calls[0].key, "POST /api/v1/signup");
  assert.deepEqual(calls[0].body, { email: "new@example.com", password: "correct-horse-battery" });
  assert.equal(calls[1].key, "POST /api/v1/login");
  // Signed in: the next call carries the token from the auto-login.
  await run("answerhatch_create_tenant", { domain: "example.com" });
  assert.equal(calls[2].headers.authorization, "Bearer " + SESSION_TOKEN);
});

test("signup surfaces the API error and does not sign in", async () => {
  const calls = stubFetch({
    "POST /api/v1/signup": { status: 400, body: { error: "account already exists: new@example.com" } },
  });
  const result = await run("answerhatch_signup", {
    email: "new@example.com",
    password: "correct-horse-battery",
  });
  assert.equal(result.isError, true);
  assert.equal(text(result), "account already exists: new@example.com");
  assert.equal(calls.length, 1, "must not attempt login after a failed signup");
});

test("subscribe returns the Stripe checkout link", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants/t-1/subscribe": { status: 200, body: { checkout_url: "https://checkout.stripe.com/c/pay/cs_test_9" } },
  });
  const result = await run("answerhatch_subscribe", { tenant_id: "t-1", plan: "starter" });
  const body = text(result);
  assert.equal(result.isError, undefined);
  assert.ok(body.includes("https://checkout.stripe.com/c/pay/cs_test_9"));
  assert.doesNotMatch(body, /14-day/);
  assert.match(body, /Stripe's secure page/);
  assert.deepEqual(calls[0].body, { plan: "starter", interval: "month" });
  assert.equal(calls[0].headers.authorization, "Bearer " + ENV_TOKEN);
});

test("subscribe surfaces an already-subscribed conflict", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants/t-1/subscribe": { status: 409, body: { error: "you already have a subscription; contact us to change plans" } },
  });
  const result = await run("answerhatch_subscribe", { tenant_id: "t-1", plan: "starter" });
  assert.equal(result.isError, true);
  assert.equal(text(result), "you already have a subscription; contact us to change plans");
});

test("subscribe sends the yearly interval and refuses plans the API no longer sells", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants/t-1/subscribe": { status: 200, body: { checkout_url: "https://checkout.stripe.com/c/pay/cs_test_9" } },
  });
  await run("answerhatch_subscribe", { tenant_id: "t-1", plan: "standard", interval: "year" });
  assert.deepEqual(calls[0].body, { plan: "standard", interval: "year" });
  const tool = TOOLS.find((t) => t.name === "answerhatch_subscribe");
  assert.equal(tool.inputSchema.plan.safeParse("professional").success, false);
  assert.equal(tool.inputSchema.plan.safeParse("personal").success, false);
});

test("subscribe passes the pricing-on-request answer through", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants/t-1/subscribe": { status: 400, body: { error: "pricing is on request; we will be in touch" } },
  });
  const result = await run("answerhatch_subscribe", { tenant_id: "t-1", plan: "starter" });
  assert.equal(result.isError, true);
  assert.equal(text(result), "pricing is on request; we will be in touch");
});

test("signup sends the invite code only when given", async () => {
  const calls = stubFetch({
    "POST /api/v1/signup": { status: 200, body: { ok: true } },
    "POST /api/v1/login": { status: 200, body: { token: SESSION_TOKEN } },
  });
  await run("answerhatch_signup", { email: "a@example.com", password: "correct horse battery", invite_code: "beta-1" });
  assert.deepEqual(calls[0].body, { email: "a@example.com", password: "correct horse battery", invite_code: "beta-1" });
  resetSession();
  const calls2 = stubFetch({
    "POST /api/v1/signup": { status: 200, body: { ok: true } },
    "POST /api/v1/login": { status: 200, body: { token: SESSION_TOKEN } },
  });
  await run("answerhatch_signup", { email: "a@example.com", password: "correct horse battery" });
  assert.equal("invite_code" in calls2[0].body, false);
});

test("create_tenant for a vouched account says no proof is needed", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants": {
      status: 200,
      body: { tenant_id: "t-7", verified: true, verify: { methods: [{ method: "dns", record: "_answerhatch.x.com", type: "TXT", value: VERIFY_VALUE }] }, next: "POST /api/v1/tenants/t-7/crawl" },
    },
  });
  const result = await run("answerhatch_create_tenant", { domain: "x.com" });
  assert.match(text(result), /already verified/);
  assert.match(text(result), /answerhatch_start_crawl/);
  assert.doesNotMatch(text(result), /Option A/);
});

test("start_crawl 409 carries the API's message and hint", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants/t-1/crawl": {
      status: 409,
      body: { error: "domain not verified", message: "Verification record not found yet.", hint: "Enter the TXT host as _answerhatch.", record: "_answerhatch.x.com", type: "TXT", value: VERIFY_VALUE, methods: [] },
    },
  });
  const result = await run("answerhatch_start_crawl", { tenant_id: "t-1" });
  assert.equal(result.isError, undefined);
  assert.match(text(result), /Verification record not found yet\./);
  assert.match(text(result), /Enter the TXT host as _answerhatch\./);
});

test("verify reports the method that passed and never claims a crawl started", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants/t-1/verify": { status: 200, body: { verified: true, method: "file", checks: {}, message: "Domain verified by the challenge file.", hint: "" } },
  });
  const ok = await run("answerhatch_verify", { tenant_id: "t-1" });
  assert.match(text(ok), /Verified by file/);
  assert.match(text(ok), /answerhatch_start_crawl/);
  stubFetch({
    "POST /api/v1/tenants/t-1/verify": { status: 200, body: { verified: false, method: null, checks: {}, message: "Verification record not found yet.", hint: "Use _answerhatch as the host." } },
  });
  const no = await run("answerhatch_verify", { tenant_id: "t-1" });
  assert.match(text(no), /Not verified yet/);
  assert.match(text(no), /never starts a crawl|never starts/);
});

test("accept_scope posts to the scope route", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants/t-1/scope/accept": { status: 200, body: { job: "accept_scope", outcome: "saved", detail: "12 terms" } },
  });
  const result = await run("answerhatch_accept_scope", { tenant_id: "t-1" });
  assert.equal(calls.length, 1);
  assert.match(text(result), /saved \(12 terms\)/);
});

test("status shows plan usage and the readiness gate", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "GET /api/v1/tenants/t-1": { status: 200, body: { stage: "crawled", phase: "done", pages_crawled: 40, verified: true, plan: "trial", calls_this_month: 90, included_calls: 100, usage_warning: true, readiness: { verdict: "fail", detail: "", remedy: "" }, blocked: { gate: "readiness" }, detail: "" } },
  });
  const body = text(await run("answerhatch_status", { tenant_id: "t-1" }));
  assert.match(body, /plan:\s+trial/);
  assert.match(body, /90 of 100 this month/);
  assert.match(body, /readiness:\s+fail/);
  assert.match(body, /readiness gate/);
});

test("create_tenant returns the tenant id and all three proof options", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants": {
      status: 200,
      body: {
        tenant_id: "t-204",
        verify: {
          token: VERIFY_VALUE,
          record: "_answerhatch.example.com",
          type: "TXT",
          value: VERIFY_VALUE,
          methods: [
            { method: "dns", record: "_answerhatch.example.com", type: "TXT", value: VERIFY_VALUE },
            { method: "file", url: "https://example.com/.well-known/answerhatch-challenge.txt", content: VERIFY_VALUE },
            { method: "meta", url: "https://example.com/", tag: '<meta name="answerhatch-verify" content="' + VERIFY_VALUE + '">' },
          ],
        },
        next: "publish any one proof then POST /api/v1/tenants/t-204/crawl",
      },
    },
  });

  const result = await run("answerhatch_create_tenant", {
    domain: "example.com",
    pages: 250,
  });
  const body = text(result);
  assert.equal(result.isError, undefined);
  assert.match(body, /Tenant t-204 registered for example\.com/);
  // all three methods are offered, DNS record and both HTTP proofs
  assert.match(body, /name: {2}_answerhatch\.example\.com/);
  assert.match(body, /type: {2}TXT/);
  assert.match(body, /\.well-known\/answerhatch-challenge\.txt/);
  assert.match(body, /<meta name="answerhatch-verify"/);
  assert.ok(body.includes(VERIFY_VALUE));
  assert.match(body, /answerhatch_start_crawl/);
  assert.deepEqual(calls[0].body, { domain: "example.com", pages: 250 });
  assert.equal(calls[0].url, API + "/api/v1/tenants");
});

test("create_tenant omits pages when the caller did not set it", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants": {
      status: 200,
      body: {
        tenant_id: "t-205",
        verify: { record: "_answerhatch.example.org", type: "TXT", value: VERIFY_VALUE },
      },
    },
  });
  await run("answerhatch_create_tenant", { domain: "example.org" });
  assert.deepEqual(calls[0].body, { domain: "example.org" });
});

test("start_crawl queues the crawl on 202", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "POST /api/v1/tenants/t-204/crawl": { status: 202, body: { queued: true } },
  });
  const result = await run("answerhatch_start_crawl", { tenant_id: "t-204" });
  assert.equal(result.isError, undefined);
  assert.match(text(result), /Crawl queued for tenant t-204/);
  assert.match(text(result), /answerhatch_status/);
  assert.equal(calls[0].headers.authorization, "Bearer " + ENV_TOKEN);
});

test("start_crawl on 409 returns all three proofs and publish-then-retry", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "POST /api/v1/tenants/t-204/crawl": {
      status: 409,
      body: {
        error: "domain not verified",
        record: "_answerhatch.example.com",
        type: "TXT",
        value: VERIFY_VALUE,
        methods: [
          { method: "dns", record: "_answerhatch.example.com", type: "TXT", value: VERIFY_VALUE },
          { method: "file", url: "https://example.com/.well-known/answerhatch-challenge.txt", content: VERIFY_VALUE },
          { method: "meta", url: "https://example.com/", tag: '<meta name="answerhatch-verify" content="' + VERIFY_VALUE + '">' },
        ],
      },
    },
  });
  const result = await run("answerhatch_start_crawl", { tenant_id: "t-204" });
  const body = text(result);
  assert.equal(result.isError, undefined, "409 is an expected state, not a tool failure");
  assert.match(body, /domain not verified/);
  assert.match(body, /Publish any ONE of these proofs, then retry answerhatch_start_crawl/);
  assert.match(body, /name: {2}_answerhatch\.example\.com/);
  assert.match(body, /\.well-known\/answerhatch-challenge\.txt/);
  assert.match(body, /<meta name="answerhatch-verify"/);
  assert.ok(body.includes(VERIFY_VALUE));
  assert.match(body, /Do not register the domain a second time/);
});

test("status reports progress while the crawl runs", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "GET /api/v1/tenants/t-204": {
      status: 200,
      body: {
        stage: "draft",
        phase: "running",
        detail: "crawled 42 of 120",
        pages_crawled: 42,
        verified: true,
      },
    },
  });
  const result = await run("answerhatch_status", { tenant_id: "t-204" });
  const body = text(result);
  assert.match(body, /stage: +draft/);
  assert.match(body, /phase: +running/);
  assert.match(body, /pages crawled: 42/);
  assert.match(body, /verified: +yes/);
  assert.match(body, /crawled 42 of 120/);
  assert.match(body, /Poll again in 20 to 30 seconds/);
});

test("status returns the snippet and instructions once live", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "GET /api/v1/tenants/t-204": {
      status: 200,
      body: {
        stage: "live",
        phase: "done",
        detail: "",
        pages_crawled: 118,
        verified: true,
        snippet: '<script src="https://cdn.answerhatch.com/t-204.js" async></script>',
        instructions: "1. Copy the snippet in this response.\n2. Paste it before </body>.",
      },
    },
  });
  const result = await run("answerhatch_status", { tenant_id: "t-204" });
  const body = text(result);
  assert.match(body, /stage: +live/);
  assert.ok(body.includes('<script src="https://cdn.answerhatch.com/t-204.js" async></script>'));
  assert.match(body, /1\. Copy the snippet in this response\./);
});

test("status without a token asks for sign-in and makes no request", async () => {
  const calls = stubFetch({});
  const result = await run("answerhatch_status", { tenant_id: "t-204" });
  assert.equal(result.isError, true);
  assert.match(text(result), /not signed in: call answerhatch_login first/);
  assert.match(text(result), /ANSWERHATCH_TOKEN/);
  assert.equal(calls.length, 0);
});

test("a tenant id with URL-unsafe characters is encoded, not injected", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "GET /api/v1/tenants/t-204%2F..%2Fadmin": {
      status: 403,
      body: { error: "no such tenant on this account" },
    },
  });
  const result = await run("answerhatch_status", { tenant_id: "t-204/../admin" });
  assert.equal(result.isError, true);
  assert.equal(text(result), "no such tenant on this account");
  assert.equal(calls[0].url, API + "/api/v1/tenants/t-204%2F..%2Fadmin");
});

test("an unreachable API is reported as a reachability problem", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  global.fetch = async () => {
    throw new TypeError("fetch failed");
  };
  const result = await run("answerhatch_status", { tenant_id: "t-204" });
  assert.equal(result.isError, true);
  assert.match(text(result), /cannot reach the AnswerHatch API at https:\/\/api\.test\.local/);
});

test("the API base falls back to production when ANSWERHATCH_API is unset", async () => {
  delete process.env.ANSWERHATCH_API;
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  const calls = stubFetch({
    "GET /api/v1/tenants/t-9": {
      status: 200,
      body: { stage: "draft", phase: "idle", detail: "", pages_crawled: 0, verified: false },
    },
  });
  await run("answerhatch_status", { tenant_id: "t-9" });
  assert.equal(calls[0].url, "https://api.answerhatch.com/api/v1/tenants/t-9");
});

test("the server registers all tools and serves a call over MCP", async () => {
  process.env.ANSWERHATCH_TOKEN = ENV_TOKEN;
  stubFetch({
    "GET /api/v1/tenants/t-77": {
      status: 200,
      body: { stage: "draft", phase: "idle", detail: "", pages_crawled: 0, verified: false },
    },
  });
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const server = await createServer();
  const client = new Client({ name: "test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const listed = await client.listTools();
  assert.deepEqual(
    listed.tools.map((t) => t.name).sort(),
    ALL_TOOLS.map((t) => t.name).sort()
  );
  assert.ok(
    listed.tools.length > TOOLS.length,
    "the e-commerce lane must be served alongside the onboarding tools"
  );
  for (const tool of listed.tools) {
    assert.ok(tool.description.length > 40, tool.name + " needs a description for the agent");
  }

  const called = await client.callTool({
    name: "answerhatch_status",
    arguments: { tenant_id: "t-77" },
  });
  transcript.push(called.content[0].text);
  assert.match(called.content[0].text, /Tenant t-77/);
  assert.match(called.content[0].text, /publish one of the proofs/);
  await client.close();
  await server.close();
});

test("no tool output in this run contained a token value", () => {
  assert.ok(transcript.length >= 12, "expected every tool result to be recorded");
  const everything = transcript.join("\n");
  assert.ok(!everything.includes(SESSION_TOKEN), "session token leaked into tool output");
  assert.ok(!everything.includes(ENV_TOKEN), "environment token leaked into tool output");
  // The scrubber would have masked a leak, which would hide it from the two
  // assertions above; nothing should have needed masking in the first place.
  assert.ok(!everything.includes("[redacted]"), "output needed scrubbing, so something leaked");
});
