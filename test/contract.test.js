// Contract test: every API call this server can make must be a route the
// AnswerHatch API serves, with the plan names and field names it accepts.
// test/api-contract.json is a hand-copied digest of the route table in
// answerhatch-core src/answerhatch/portal.py (_api_v1) and selfserve.py
// (PLAN_PRICES_USD, QUOTED_PLANS, BILLING_INTERVALS). When the API changes,
// update the digest in the same PR as the matching tool change; the digest
// records the core commit it was read from.

import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { callTool, resetSession, TOOLS } from "../index.js";

const contract = JSON.parse(
  readFileSync(new URL("./api-contract.json", import.meta.url), "utf8")
);
const realFetch = global.fetch;

// Turn "/api/v1/tenants/t-1/crawl" into the contract's "/api/v1/tenants/{id}/crawl".
function generalise(path) {
  return path.replace(/^(\/api\/v1\/tenants\/)[^/]+/, "$1{id}");
}

beforeEach(() => {
  resetSession();
  process.env.ANSWERHATCH_TOKEN = "contract_tok_zz";
  process.env.ANSWERHATCH_API = "https://api.test.local";
});

after(() => {
  global.fetch = realFetch;
  delete process.env.ANSWERHATCH_API;
  delete process.env.ANSWERHATCH_TOKEN;
});

test("every tool calls a route in the API contract, with fields the API reads", async () => {
  const seen = new Map();
  global.fetch = async (url, init = {}) => {
    const key = init.method + " " + generalise(new URL(url).pathname);
    seen.set(key, init.body ? Object.keys(JSON.parse(init.body)) : []);
    return { status: 500, json: async () => ({ error: "stub" }) };
  };
  const argsFor = {
    answerhatch_signup: { email: "a@example.com", password: "x".repeat(12), invite_code: "c" },
    answerhatch_login: { email: "a@example.com", password: "x".repeat(12) },
    answerhatch_create_tenant: { domain: "example.com", pages: 10 },
    answerhatch_start_crawl: { tenant_id: "t-1" },
    answerhatch_status: { tenant_id: "t-1" },
    answerhatch_subscribe: { tenant_id: "t-1", plan: "starter", interval: "month" },
    answerhatch_verify: { tenant_id: "t-1" },
    answerhatch_accept_scope: { tenant_id: "t-1" },
  };
  for (const tool of TOOLS) {
    assert.ok(argsFor[tool.name], "add contract args for new tool " + tool.name);
    await callTool(tool.name, argsFor[tool.name]);
  }
  for (const [key, fields] of seen) {
    const route = contract.routes[key];
    assert.ok(route, "tool calls a route the API does not serve: " + key);
    for (const f of fields) {
      assert.ok(route.body.includes(f), key + " sends a field the API ignores: " + f);
    }
  }
});

test("subscribe plan and interval enums match what the API sells", () => {
  const tool = TOOLS.find((t) => t.name === "answerhatch_subscribe");
  const plans = tool.inputSchema.plan.options;
  assert.deepEqual([...plans].sort(), [...contract.paid_plans].sort());
  const intervals = tool.inputSchema.interval.unwrap().options;
  assert.deepEqual([...intervals].sort(), [...contract.billing_intervals].sort());
});

test("the contract names the core commit it was read from", () => {
  assert.match(contract.source_commit, /^[0-9a-f]{7,40}$/);
});
