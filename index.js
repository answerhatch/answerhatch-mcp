#!/usr/bin/env node
// answerhatch-mcp: the AnswerHatch self-serve onboarding API as MCP tools, so
// an agent can take a customer from sign-in to a live answer box without a
// console and without an operator. Every tool in TOOLS is a thin client of
// https://api.answerhatch.com/api/v1; the ordering rules the API enforces
// (register a domain, publish the TXT record, then crawl) are stated in the
// tool descriptions, because the agent reading them is the one that has to
// follow them.
//
// The e-commerce lane (ECOMMERCE_TOOLS, in ecommerce-tools.js and
// store-backends.js) answers dynamic commerce facts live from the tenant's own
// store: price, variants, stock, policies, shipping bands. It is read-only, it
// carries its own provenance block, and it refuses rather than guesses, so the
// cite-or-refuse contract holds for the facts a static crawl goes stale on.
//
// The operator lane (operator-tools.js) is the exception to everything above,
// and is deliberately switched on by a token rather than by this file: it
// bridges to the Management Console for the whole estate, and its tools are
// listed by the console at startup rather than written here, so what a token
// may do is decided by the token. Without ANSWERHATCH_OPERATOR_TOKEN this
// process serves exactly the two lanes above and makes no operator request at
// all.

import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ECOMMERCE_TOOLS } from "./ecommerce-tools.js";
import { scrubSecrets, secretValues } from "./redact.js";
import { getOperatorBridge, requestOperatorLaneFromCli } from "./operator-tools.js";

const PKG_VERSION = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8")
).version;

const DEFAULT_API = "https://api.answerhatch.com";
const NO_AUTH =
  "not signed in: call answerhatch_login first, or start this server with " +
  "ANSWERHATCH_TOKEN set in its environment";

// The bearer token for this stdio session. Memory only: never written to
// disk, never logged, never returned in tool output.
let sessionToken = "";

/** Forget the session token. Exported for tests and for re-login. */
export function resetSession() {
  sessionToken = "";
}

class ToolError extends Error {}

function apiBase() {
  return (process.env.ANSWERHATCH_API || DEFAULT_API).replace(/\/+$/, "");
}

function bearer() {
  return sessionToken || process.env.ANSWERHATCH_TOKEN || "";
}

// Last line of defence on output: a secret must not reach the transcript even
// if a future edit puts a response body somewhere it does not belong. The
// list of which values count as secrets lives in redact.js, so the operator
// token and the Shopify Storefront token are scrubbed here whether or not
// those lanes are switched on, and a credential is added in one place.
function scrub(text) {
  return scrubSecrets(text, secretValues(process.env, [bearer()]));
}

async function call(method, path, { body, auth = true } = {}) {
  const headers = { "content-type": "application/json" };
  if (auth) {
    const token = bearer();
    if (!token) throw new ToolError(NO_AUTH);
    headers.authorization = "Bearer " + token;
  }
  let res;
  try {
    res = await fetch(apiBase() + path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (err) {
    throw new ToolError(
      "cannot reach the AnswerHatch API at " + apiBase() + ": " + err.message
    );
  }
  let data;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { status: res.status, data: data && typeof data === "object" ? data : {} };
}

function fault(data, status, fallback) {
  // The API's own error string is the useful one; the status code is only a
  // fallback for a body that did not carry one.
  return new ToolError(data.error || fallback + " (HTTP " + status + ")");
}

// Format the proof options the API returned. The API sends a `methods`
// list (DNS record, well-known file, homepage meta tag); older responses
// carried only the DNS fields, so fall back to those if the list is absent.
function methodsBlock(data) {
  const methods = Array.isArray(data.methods) ? data.methods : null;
  if (!methods) {
    return [
      "  DNS TXT record:",
      "    name:  " + data.record,
      "    type:  " + (data.type || "TXT"),
      "    value: " + data.value,
    ].join("\n");
  }
  const lines = [];
  for (const m of methods) {
    if (m.method === "dns") {
      lines.push(
        "  Option A - DNS TXT record (no deploy; can take a few minutes to appear):",
        "    name:  " + m.record,
        "    type:  " + (m.type || "TXT"),
        "    value: " + m.value
      );
    } else if (m.method === "file") {
      lines.push(
        "  Option B - a file on the site (an agent with write access can add this):",
        "    url:      " + m.url,
        "    contents: " + m.content
      );
    } else if (m.method === "meta") {
      lines.push(
        "  Option C - a tag in the homepage <head> (an agent with write access can add this):",
        "    url: " + m.url,
        "    tag: " + m.tag
      );
    }
  }
  return lines.join("\n");
}

// ----- tool bodies -----

async function login({ email, password }) {
  const { status, data } = await call("POST", "/api/v1/login", {
    body: { email, password },
    auth: false,
  });
  if (status !== 200 || !data.token) throw fault(data, status, "login failed");
  sessionToken = data.token;
  return (
    "Signed in as " + email + " at " + apiBase() + ".\n" +
    "The token is held in memory for this session and is never shown in tool " +
    "output. Continue with answerhatch_create_tenant."
  );
}

async function signup({ email, password, invite_code }) {
  const body = { email, password };
  if (invite_code) body.invite_code = invite_code;
  const { status, data } = await call("POST", "/api/v1/signup", {
    body,
    auth: false,
  });
  if (status !== 200 || !data.ok) throw fault(data, status, "signup failed");
  // Sign straight in so onboarding continues without a second step.
  await login({ email, password });
  return (
    "Account created for " + email + " and signed in at " + apiBase() + ".\n" +
    "The token is held in memory for this session only. Continue with " +
    "answerhatch_create_tenant."
  );
}

async function createTenant({ domain, pages }) {
  const body = { domain };
  if (pages !== undefined && pages !== null) body.pages = pages;
  const { status, data } = await call("POST", "/api/v1/tenants", { body });
  if (status !== 200 || !data.tenant_id) {
    throw fault(data, status, "could not register that domain");
  }
  const verify = data.verify || {};
  if (data.verified) {
    // A trusted account is vouched for at registration; no proof is wanted.
    return [
      "Tenant " + data.tenant_id + " registered for " + domain + " and already verified.",
      "",
      "No proof of control is needed for this account. Call answerhatch_start_crawl " +
        "with tenant_id \"" + data.tenant_id + "\".",
    ].join("\n");
  }
  return [
    "Tenant " + data.tenant_id + " registered for " + domain + ".",
    "",
    "The crawl has not started. Prove you control " + domain + " by ANY ONE " +
      "of these, whichever is easiest. If you can edit the site, the file or " +
      "the meta tag is usually fastest; the DNS record needs no deploy.",
    "",
    methodsBlock(verify),
    "",
    "Then call answerhatch_start_crawl with tenant_id \"" + data.tenant_id + "\".",
  ].join("\n");
}

async function startCrawl({ tenant_id }) {
  const path = "/api/v1/tenants/" + encodeURIComponent(tenant_id) + "/crawl";
  const { status, data } = await call("POST", path);
  if (status === 409) {
    // Expected, not a failure: the record is missing or has not propagated.
    // Returned as ordinary content so the agent acts on it rather than
    // treating the step as broken.
    return [
      "Not started: " + (data.error || "domain not verified") + ".",
      ...(data.message ? [data.message] : []),
      "",
      "Publish any ONE of these proofs, then retry answerhatch_start_crawl:",
      "",
      methodsBlock(data),
      "",
      ...(data.hint ? [data.hint, ""] : []),
      "If you already published one, it may not be visible yet: DNS can take " +
        "a few minutes, and a file or meta tag has to be deployed and reachable. " +
        "Wait a moment and call answerhatch_start_crawl again. Do not register " +
        "the domain a second time.",
    ].join("\n");
  }
  if (status !== 202) throw fault(data, status, "could not start the crawl");
  return (
    "Crawl queued for tenant " + tenant_id + ".\n" +
    "It runs in the background. Poll answerhatch_status every 20 to 30 " +
    "seconds until the stage reads live."
  );
}

async function verifyDomain({ tenant_id }) {
  const path = "/api/v1/tenants/" + encodeURIComponent(tenant_id) + "/verify";
  const { status, data } = await call("POST", path);
  if (status !== 200) throw fault(data, status, "could not check verification");
  const lines = [
    data.verified
      ? "Verified" + (data.method ? " by " + data.method : "") + "."
      : "Not verified yet.",
  ];
  if (data.message) lines.push(data.message);
  if (data.hint) lines.push(data.hint);
  lines.push(
    data.verified
      ? "Next: call answerhatch_start_crawl."
      : "Publish one proof (DNS record, file, or homepage meta tag) and call " +
        "answerhatch_verify again. This check never starts a crawl."
  );
  return lines.join("\n");
}

async function acceptScope({ tenant_id }) {
  const path = "/api/v1/tenants/" + encodeURIComponent(tenant_id) + "/scope/accept";
  const { status, data } = await call("POST", path);
  if (status !== 200) throw fault(data, status, "could not accept the scope");
  return (
    "Scope accepted for tenant " + tenant_id + ": " + (data.outcome || "saved") +
    (data.detail ? " (" + data.detail + ")" : "") + "."
  );
}

async function tenantStatus({ tenant_id }) {
  const path = "/api/v1/tenants/" + encodeURIComponent(tenant_id);
  const { status, data } = await call("GET", path);
  if (status !== 200) throw fault(data, status, "could not read that tenant");
  const lines = [
    "Tenant " + tenant_id,
    "  stage:         " + (data.stage || "unknown"),
    "  phase:         " + (data.phase || "idle"),
    "  pages crawled: " + (data.pages_crawled ?? 0),
    "  verified:      " + (data.verified ? "yes" : "no"),
  ];
  if (data.plan) lines.push("  plan:          " + data.plan);
  if (data.included_calls) {
    lines.push(
      "  answers:       " + (data.calls_this_month ?? 0) + " of " + data.included_calls +
        " this month" + (data.usage_warning ? " (80 percent or more used)" : "")
    );
  }
  if (data.readiness && data.readiness.verdict && data.readiness.verdict !== "not_assessed") {
    lines.push("  readiness:     " + data.readiness.verdict);
  }
  if (data.blocked) {
    lines.push("  blocked:       the readiness gate is holding this site back from going live");
  }
  if (data.detail) lines.push("  detail:        " + data.detail);
  lines.push("");
  if (data.snippet) {
    lines.push("Live. Paste this snippet into the site:", "", data.snippet, "");
    if (data.instructions) lines.push(data.instructions);
  } else if (!data.verified && (data.phase || "idle") === "idle") {
    lines.push(
      "Next: publish one of the proofs from answerhatch_create_tenant (DNS " +
        "record, a file, or a homepage meta tag), then call answerhatch_start_crawl."
    );
  } else if (data.phase === "failed") {
    lines.push("The crawl failed. Call answerhatch_start_crawl again to retry.");
  } else if (["queued", "planning", "running"].includes(data.phase)) {
    lines.push("Crawl in progress. Poll again in 20 to 30 seconds.");
  } else {
    lines.push("Next: call answerhatch_start_crawl if no crawl has run yet.");
  }
  return lines.join("\n");
}

async function subscribe({ tenant_id, plan, interval }) {
  const path = "/api/v1/tenants/" + encodeURIComponent(tenant_id) + "/subscribe";
  const { status, data } = await call("POST", path, {
    body: { plan, interval: interval || "month" },
  });
  if (status !== 200 || !data.checkout_url) {
    throw fault(data, status, "could not start checkout");
  }
  return [
    "Checkout ready: " + plan + " plan (billed by the " + (interval || "month") +
      "), tenant " + tenant_id + ".",
    "",
    "Open this link in a browser to enter the card:",
    data.checkout_url,
    "",
    "The card is entered on Stripe's secure page, never here. If a free trial " +
      "applies, Stripe shows its length and the first charge date at checkout.",
  ].join("\n");
}

// ----- tool table -----

const TENANT_ARG = {
  tenant_id: z.string().describe("tenant id returned by answerhatch_create_tenant"),
};

export const TOOLS = [
  {
    name: "answerhatch_signup",
    title: "Create an AnswerHatch account",
    description:
      "Create a new AnswerHatch account and sign in, so the rest of onboarding " +
      "runs without leaving the agent. Signup is open self-serve. Use this when " +
      "the user has no account yet; if they already have one, use " +
      "answerhatch_login instead. Never print the password back to the user.",
    inputSchema: {
      email: z.string().describe("account email address"),
      password: z
        .string()
        .describe("a strong password for the new account, at least 10 characters"),
      invite_code: z
        .string()
        .optional()
        .describe("invite code, only needed while signup is invite-only"),
    },
    impl: signup,
  },
  {
    name: "answerhatch_login",
    title: "Sign in to AnswerHatch",
    description:
      "Sign in and hold the bearer token for the rest of this session. Call " +
      "this once before any other answerhatch tool. Skip it when the server " +
      "was started with ANSWERHATCH_TOKEN set. This tool does not create " +
      "accounts: use answerhatch_signup, or sign up at answerhatch.com/signup. " +
      "Never print the password back to the user.",
    inputSchema: {
      email: z.string().describe("account email address"),
      password: z.string().describe("account password"),
    },
    impl: login,
  },
  {
    name: "answerhatch_create_tenant",
    title: "Register a domain",
    description:
      "Register one domain and return its tenant id plus three ways to prove " +
      "the customer controls it: a DNS TXT record, a file at " +
      "/.well-known/answerhatch-challenge.txt, or a <meta> tag on the homepage. " +
      "Any one is enough. If you can edit the site, publishing the file or the " +
      "meta tag yourself is usually fastest. The crawl does not start here: " +
      "publish one proof, then call answerhatch_start_crawl. Call this once per " +
      "site; if a crawl will not start, retry the crawl rather than registering " +
      "again.",
    inputSchema: {
      domain: z
        .string()
        .describe("bare hostname such as example.com, no scheme and no path"),
      pages: z
        .number()
        .int()
        .min(1)
        .max(2000)
        .optional()
        .describe("crawl budget in pages, default 120, maximum 2000"),
    },
    impl: createTenant,
  },
  {
    name: "answerhatch_start_crawl",
    title: "Start the crawl",
    description:
      "Start the crawl for a registered tenant. Call it only after one of the " +
      "proofs from answerhatch_create_tenant (DNS record, file, or meta tag) is " +
      "published. If no proof is visible yet the tool returns all three options " +
      "again with instructions to publish one and retry: wait about a minute and " +
      "call this tool again. The crawl is asynchronous, so poll answerhatch_status " +
      "afterwards.",
    inputSchema: TENANT_ARG,
    impl: startCrawl,
  },
  {
    name: "answerhatch_status",
    title: "Check tenant status",
    description:
      "Report a tenant's lifecycle stage, worker phase, pages crawled and " +
      "domain verification. Poll this every 20 to 30 seconds while a crawl " +
      "runs. When the stage reaches live it also returns the embed snippet " +
      "and the steps for pasting it into the site, which is the end of " +
      "onboarding.",
    inputSchema: TENANT_ARG,
    impl: tenantStatus,
  },
  {
    name: "answerhatch_subscribe",
    title: "Start a paid subscription",
    description:
      "Start a paid subscription for a live tenant and return a Stripe checkout " +
      "link for the user to open. Card details are entered on Stripe's hosted " +
      "page, never here. Call once the tenant is live (answerhatch_status shows " +
      "the embed snippet). Self-serve plans: starter and standard, billed by " +
      "the month or the year. Larger estates are quoted, not self-serve. If the " +
      "API answers that pricing is on request, tell the user the team will be " +
      "in touch rather than retrying.",
    inputSchema: {
      tenant_id: z.string().describe("tenant id from answerhatch_create_tenant"),
      plan: z.enum(["starter", "standard"]).describe("the plan to subscribe to"),
      interval: z
        .enum(["month", "year"])
        .optional()
        .describe("billing interval, default month"),
    },
    impl: subscribe,
  },
  {
    name: "answerhatch_verify",
    title: "Check domain verification",
    description:
      "Check now whether a published proof (DNS record, file, or homepage meta " +
      "tag) is visible, and report which method passed or why none did. Never " +
      "starts a crawl, so it is safe to call repeatedly while a DNS record " +
      "propagates. Once it reports verified, call answerhatch_start_crawl.",
    inputSchema: TENANT_ARG,
    impl: verifyDomain,
  },
  {
    name: "answerhatch_accept_scope",
    title: "Accept the drafted scope",
    description:
      "Accept the topic vocabulary AnswerHatch drafted from the crawled site, so " +
      "the widget knows which questions are in scope. Call it only after the " +
      "user has had the chance to review the scope in the console, because it " +
      "changes what the widget will answer.",
    inputSchema: TENANT_ARG,
    impl: acceptScope,
  },
];

// The full tool set this server serves from code it can see. TOOLS stays the
// AnswerHatch API surface (test/contract.test.js holds it to the API contract);
// the commerce tools talk to a tenant's own store, not to api.answerhatch.com,
// so they are listed separately and checked by their own tests. The operator
// lane is not here at all: its tools are listed by the console at startup, so
// the token decides the set and there is no list in this repository to drift
// from it. servedTools() is what the server and the call funnel both use.
export const ALL_TOOLS = [...TOOLS, ...ECOMMERCE_TOOLS];

const LOCAL_TOOL_NAMES = ALL_TOOLS.map((t) => t.name);

function operatorBridge() {
  return getOperatorBridge({ reservedNames: LOCAL_TOOL_NAMES });
}

// Everything this process serves right now: the two static lanes, plus whatever
// the console listed for an operator token. Cached against the bridge, because
// rebuilding it means converting a JSON Schema per tool per call.
let servedCache = { bridge: null, tools: null };

async function servedTools() {
  const bridge = operatorBridge();
  if (!bridge) return ALL_TOOLS;
  if (servedCache.bridge === bridge && servedCache.tools) return servedCache.tools;
  const tools = [...ALL_TOOLS, ...(await bridge.descriptors())];
  servedCache = { bridge, tools };
  return tools;
}

function content(text, isError) {
  const out = { content: [{ type: "text", text: scrub(text) }] };
  if (isError) out.isError = true;
  return out;
}

/** Scrub a result the bridge took off the wire without reshaping it. The
 * bridge scrubs its own text against the environment's secrets; this is the
 * session token's turn, so a console answer that echoed a token from either
 * lane comes back masked. */
function scrubResult(result) {
  const secrets = secretValues(process.env, [bearer()]);
  return {
    ...result,
    content: (result.content ?? []).map((block) =>
      block && typeof block.text === "string" ? { ...block, text: scrubSecrets(block.text, secrets) } : block
    ),
  };
}

/** Run a tool by name and return MCP content. The server and the tests both
 * go through here, so error shaping is tested rather than assumed. */
export async function callTool(name, args = {}) {
  const tool = (await servedTools()).find((t) => t.name === name);
  if (tool) {
    try {
      const result = await tool.impl(args);
      return tool.rawResult ? scrubResult(result) : content(result, false);
    } catch (err) {
      return content(err instanceof ToolError ? err.message : String(err), true);
    }
  }
  // A tool the console listed after startup (the status tool re-reads the list)
  // is served even though the client has not re-listed yet.
  const bridge = operatorBridge();
  if (bridge?.serves(name)) return bridge.callTool(name, args);
  return content("unknown tool: " + name, true);
}

export async function createServer() {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const server = new McpServer({ name: "answerhatch", version: PKG_VERSION });
  for (const tool of await servedTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      },
      (args) => callTool(tool.name, args)
    );
  }
  return server;
}

async function main() {
  // argv is read here and nowhere else, so a client that passes an argument
  // this server does not know is simply ignored, as it always was.
  if (process.argv.slice(2).includes("--operator")) requestOperatorLaneFromCli();
  const { StdioServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/stdio.js"
  );
  const server = await createServer();
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // stderr only: stdout is the MCP transport.
    process.stderr.write("answerhatch-mcp failed to start: " + err.message + "\n");
    process.exit(1);
  });
}
