// The operator lane: a bridge between a local stdio MCP client and the
// AnswerHatch Management Console.
//
// The tenant lanes in this package answer questions about one site, with a
// token that site's owner minted. This lane answers questions about the whole
// estate, and it is the only lane here that can change something: pause a
// client's widget, vouch a domain, set a plan, publish an FAQ. So the whole of
// it is one rule: the token decides what this process may see and do, and this
// file never decides for itself.
//
// Concretely that means three things. The tool list is not written here. It is
// fetched from the endpoint with `tools/list` when the server starts, so a
// read-only token is served read-only tools and a revoked token is served
// nothing, with no list in this repository for the two to drift apart. Every
// call is forwarded verbatim, so a parameter this package has never heard of
// still reaches the console. And the bearer token is held in memory, sent to
// one URL, and scrubbed from every piece of text that leaves here.
//
// The endpoint is `POST <api>/api/mcp/operator`, spoken to over plain JSON-RPC
// 2.0. It is the same endpoint a client can connect to directly over
// Streamable HTTP; this lane exists for the cases where the agent wants the
// console and the tenant's store in one process.

import { z } from "zod";
import {
  RequestTimeoutError,
  UnsafeUrlError,
  UnresolvableHostError,
  assertPublicHttpsUrl,
  fetchWithDeadline,
} from "./ssrf-guard.js";
import { scrubSecrets, secretValues } from "./redact.js";

const DEFAULT_API = "https://api.answerhatch.com";
const OPERATOR_PATH = "/api/mcp/operator";
const DEFAULT_TIMEOUT_MS = 8000;

// Where a staff member mints and revokes these. Quoted in every message about
// a token problem, because a bad token is the commonest failure by a long way
// and the fix is never in this process.
const TOKEN_CONSOLE = "https://answerhatch.com/internal?view=mcp";

/** The name of the local diagnostic tool this lane adds. It is the only tool
 * here whose definition is written in this file, and it exists so that a
 * failure has somewhere to be reported: a lane that silently serves nothing
 * looks identical to a lane that was never switched on. */
export const OPERATOR_STATUS_TOOL = "operator_status";

/** Thrown inside the bridge for anything that stops a call reaching the
 * console. Carries a `kind` so the wording can be chosen per case, and never
 * carries the token: the message goes into tool output. */
class OperatorLaneError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

function textResult(text, isError) {
  const out = { content: [{ type: "text", text }] };
  if (isError) out.isError = true;
  return out;
}

function trimmed(value) {
  return String(value ?? "").trim();
}

/** Whether this process should serve the operator lane at all. A token is the
 * switch, because a token is the thing that makes the lane mean anything; the
 * two explicit switches are there for a caller that would rather not put a
 * secret in the environment before knowing whether the lane is wanted. */
export function operatorEnabled(env = process.env) {
  return Boolean(trimmed(env.ANSWERHATCH_OPERATOR_TOKEN)) ||
    trimmed(env.ANSWERHATCH_OPERATOR) === "1" ||
    cliRequested;
}

// Set once at startup from argv. Module state rather than an argument because
// the lane is reached lazily from the tool funnel, which has no argv to pass.
let cliRequested = false;

/** Record that the process was started with `--operator`. Same effect as
 * ANSWERHATCH_OPERATOR=1, and it is the only thing argv can do here. */
export function requestOperatorLaneFromCli(requested = true) {
  cliRequested = requested;
}

/** Deadline for one operator request. Same clamp as the store lane, so one
 * habit covers the whole package. */
export function operatorTimeoutMs(env = process.env) {
  const raw = Number(env.ANSWERHATCH_OPERATOR_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 250 && raw <= 60000 ? raw : DEFAULT_TIMEOUT_MS;
}

/** Where the console's MCP endpoint lives.
 *
 * ANSWERHATCH_OPERATOR_URL wins outright, for a console served somewhere that
 * is not under the API host. Otherwise the path is hung off whichever API base
 * is configured, so pointing this package at a staging box is one variable
 * rather than two pointing at the same machine. */
export function operatorEndpoint(env = process.env) {
  const explicit = trimmed(env.ANSWERHATCH_OPERATOR_URL);
  if (explicit) return explicit;
  const base =
    trimmed(env.ANSWERHATCH_API_URL) || trimmed(env.ANSWERHATCH_API) || DEFAULT_API;
  return base.replace(/\/+$/, "") + OPERATOR_PATH;
}

/** The schema a remote tool published, turned into something the MCP server
 * can validate with.
 *
 * A remote tool's schema arrives as JSON Schema and the MCP server API takes
 * Zod, so it is converted, and the conversion is then checked by converting
 * back: the schema that goes out on `tools/list` is the one the endpoint
 * published, not an approximation the client then fills arguments into.
 *
 * Anything that will not survive that, or that will not parse at all, becomes
 * a permissive object which accepts any arguments and forwards them untouched.
 * That is the honest fallback: refusing to serve a tool because its schema is
 * unusual is worse than serving it without local validation, since the console
 * validates the call anyway. */
function operatorSchemaFor(remoteSchema) {
  const permissive = () => ({ schema: z.object({}).catchall(z.unknown()), converted: false });
  if (!remoteSchema || typeof remoteSchema !== "object" || Array.isArray(remoteSchema)) {
    return permissive();
  }
  try {
    const schema = z.fromJSONSchema(remoteSchema, { io: "input" });
    z.toJSONSchema(schema, { io: "input" });
    return { schema, converted: true };
  } catch {
    return permissive();
  }
}

export class OperatorBridge {
  /**
   * @param env                environment to read configuration from
   * @param fetchImpl          transport, for tests
   * @param lookupImpl         DNS resolver passed to the guard, for tests
   * @param reservedNames      tool names already served by another lane
   * @param log                where to write startup problems (stderr, never stdout)
   */
  constructor({
    env = process.env,
    fetchImpl = globalThis.fetch,
    lookupImpl = undefined,
    reservedNames = [],
    log = (line) => process.stderr.write(line),
  } = {}) {
    this.env = env;
    this.fetch = fetchImpl;
    this.lookup = lookupImpl;
    this.log = log;
    this.url = operatorEndpoint(env);
    this.token = trimmed(env.ANSWERHATCH_OPERATOR_TOKEN);
    this.prefix = String(env.ANSWERHATCH_OPERATOR_PREFIX ?? "");
    this.timeoutMs = operatorTimeoutMs(env);
    this.allowLocal = trimmed(env.ANSWERHATCH_ALLOW_LOCAL_OPERATOR) === "1";
    this.reserved = new Set([...reservedNames, OPERATOR_STATUS_TOOL]);
    this._requestId = 0;
    this._listed = null;
    this._skipped = [];
    this._exposed = new Map();
  }

  /** Exposed name for a tool the endpoint published. */
  exposedName(remoteName) {
    return this.prefix + remoteName;
  }

  /** The remote name behind an exposed name, or null when this bridge never
   * served it. Cache only: no call in here triggers discovery, so a revoked
   * token cannot turn every tool call into another request. */
  remoteNameFor(exposedName) {
    return this._exposed.get(exposedName) ?? null;
  }

  serves(exposedName) {
    return this._exposed.has(exposedName);
  }

  /** Names this bridge serves, in the order the endpoint published them. */
  servedNames() {
    return [...this._exposed.keys()];
  }

  /**
   * Ask the console which tools this token may use, and keep the answer for
   * the session.
   *
   * One attempt per process, cached whichever way it went: the set of tools a
   * token may use does not change under one conversation, and retrying a
   * refusal on every call would put a request in front of every answer for a
   * token that will never be accepted. The status tool passes `refresh` and is
   * the way a console that was restarting gets found again without restarting
   * this process; when that succeeds the tools become callable straight away,
   * and show in the client's own list after a reconnect.
   */
  async listTools({ refresh = false } = {}) {
    if (this._listed && !refresh) return this._listed;
    // A refresh starts the table again rather than appending to it, or the
    // second read reports every tool the first read already took.
    this._exposed.clear();
    this._skipped = [];
    if (!this.token) {
      this._listed = {
        ok: false,
        tools: [],
        checkedAt: new Date().toISOString(),
        error: new OperatorLaneError(
          "no_token",
          "No operator token is set, so the operator lane asked the console for nothing. " +
            "Mint an ah_op_ token at " + TOKEN_CONSOLE + " and set ANSWERHATCH_OPERATOR_TOKEN."
        ),
      };
      return this._listed;
    }
    try {
      const result = await this.#request("tools/list");
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      const listed = tools.filter((tool) => this.#remember(tool));
      this._listed = {
        ok: true,
        tools,
        scope: this.#scopeOf(result),
        listed,
        checkedAt: new Date().toISOString(),
        error: null,
      };
    } catch (err) {
      this._listed = {
        ok: false,
        tools: [],
        checkedAt: new Date().toISOString(),
        error: this.#toLaneError(err),
      };
      this.log("answerhatch-mcp: operator lane: " + this._listed.error.message + "\n");
    }
    return this._listed;
  }

  /**
   * The MCP tools this bridge serves: whatever the console published, plus the
   * status tool, which is served whether or not discovery worked, since that
   * is precisely when someone needs to ask what happened.
   *
   * A tool whose published schema could not be converted is still served, with
   * arguments passed through to the console to be validated there. A tool whose
   * name another lane already holds is not served, and says so in the status
   * tool: the answer to a name clash is a prefix, never a stolen name.
   */
  async descriptors() {
    const listed = await this.listTools();
    const descriptors = [];
    for (const tool of listed.ok ? listed.tools : []) {
      const name = this.exposedName(String(tool?.name ?? ""));
      if (!this._exposed.has(name)) continue;
      const { schema, converted } = operatorSchemaFor(tool.inputSchema);
      const description =
        typeof tool.description === "string" && tool.description.trim()
          ? tool.description
          : "Operator console tool " + tool.name + ", served as the console describes it.";
      descriptors.push({
        name,
        ...(typeof tool.title === "string" && tool.title ? { title: tool.title } : {}),
        description: converted
          ? description
          : description + " (this server could not read its published argument schema, so arguments are forwarded to the console unchecked.)",
        inputSchema: schema,
        ...(tool.annotations && typeof tool.annotations === "object" ? { annotations: tool.annotations } : {}),
        // rawResult: the console's own MCP result is handed back as it came, so
        // a second content block or an image survives the trip.
        rawResult: true,
        impl: (args) => this.callTool(name, args),
      });
    }
    descriptors.push({
      name: OPERATOR_STATUS_TOOL,
      title: "Check the operator lane",
      description:
        "Report what the operator lane is pointed at, whether the token was accepted, which " +
        "operator tools it is serving and why any were refused, and the time it last asked. " +
        "Call it when an operator tool is missing or a console question comes back empty. " +
        "Read-only: it changes nothing, and it re-reads the console's tool list.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
      impl: () => this.statusText(),
    });
    return descriptors;
  }

  /** Forward one call to the console and hand back its answer as an MCP
   * result: the content blocks the console sent, its own isError flag, and
   * nothing invented in between. */
  async callTool(exposedName, args = {}) {
    const remoteName = this.remoteNameFor(exposedName);
    if (!remoteName) {
      return textResult(
        "The operator lane does not serve " + exposedName + ". Call " + OPERATOR_STATUS_TOOL +
          " to see which operator tools this token gets.",
        true
      );
    }
    try {
      const result = await this.#request("tools/call", {
        name: remoteName,
        arguments: args && typeof args === "object" ? args : {},
      });
      return this.#callResult(result);
    } catch (err) {
      return textResult(this.#toLaneError(err).message, true);
    }
  }

  /** Plain-English state of this lane, for the status tool and for whoever is
   * debugging a console that will not answer. */
  async statusText() {
    const listed = await this.listTools({ refresh: true });
    const lines = [
      "Operator lane",
      "  endpoint:    " + this.url,
      "  token:       " + (this.token ? "set (never shown here)" : "not set"),
      "  tools:       " + (this._exposed.size
        ? this._exposed.size + " served" + (this.prefix ? " (prefixed with \"" + this.prefix + "\")" : "")
        : "none"),
    ];
    if (this._exposed.size) lines.push("               " + this.servedNames().join(", "));
    if (listed.ok && listed.scope) lines.push("  scope:       " + listed.scope + " (as the console states it)");
    if (this._skipped.length) {
      lines.push("  not served:  " + this._skipped.map((s) => s.name + " (" + s.reason + ")").join("; "));
    }
    lines.push("  asked:       " + listed.checkedAt);
    if (!listed.ok) {
      lines.push("", listed.error.message);
    } else {
      lines.push(
        "",
        "Which tools appear here is the token's scope, decided at " + TOKEN_CONSOLE +
          ". Write tools appear only for a token that was given write access. " +
          "A tool served here acts on the live estate, so read what the answer says before repeating one that changes something."
      );
    }
    return lines.join("\n");
  }

  // ----- the wire -----

  async #request(method, params) {
    // Re-checked on every call rather than once at startup: the guard is cheap
    // and a URL that was safe when the process started is not necessarily safe
    // later, since it came from an environment variable somebody typed.
    try {
      await assertPublicHttpsUrl(this.url, {
        lookupImpl: this.lookup,
        label: "operator endpoint " + this.url,
        allowLoopback: this.allowLocal,
      });
    } catch (err) {
      if (err instanceof UnsafeUrlError) {
        throw new OperatorLaneError(
          "blocked",
          err.message + ". The operator token was not sent anywhere. Fix ANSWERHATCH_OPERATOR_URL; " +
            "a local development endpoint is allowed only with ANSWERHATCH_ALLOW_LOCAL_OPERATOR=1, " +
            "and only on loopback."
        );
      }
      if (err instanceof UnresolvableHostError) {
        throw new OperatorLaneError(
          "unreachable",
          "The operator endpoint host could not be resolved, so nothing was sent: " + err.message
        );
      }
      throw err;
    }

    const body = { jsonrpc: "2.0", id: ++this._requestId, method };
    if (params !== undefined) body.params = params;

    let res;
    try {
      res = await fetchWithDeadline(
        this.url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
            authorization: "Bearer " + this.token,
          },
          body: JSON.stringify(body),
          // Refused rather than followed: a redirect target has not been
          // authorised by the operator, and repeating a POST would replay the
          // bearer token to it.
          redirect: "manual",
        },
        { fetchImpl: this.fetch, timeout: this.timeoutMs }
      );
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        throw new OperatorLaneError(
          "timeout",
          "The operator endpoint did not answer within " + this.timeoutMs +
            " ms, so the console was neither read nor changed. Nothing here is a statement about " +
            "the estate: say you will check again. Raise ANSWERHATCH_OPERATOR_TIMEOUT_MS if the " +
            "console is legitimately slow."
        );
      }
      if (err instanceof UnsafeUrlError) {
        throw new OperatorLaneError("blocked", err.message);
      }
      throw new OperatorLaneError(
        "unreachable",
        "Cannot reach the operator endpoint at " + this.url + ": " + err.message +
          ". The onboarding and commerce tools are unaffected."
      );
    }
    return await this.#readResult(res, method);
  }

  async #readResult(res, method) {
    const status = res.status ?? 0;
    if (status === 401 || status === 403) {
      throw new OperatorLaneError(
        status === 401 ? "unauthorized" : "forbidden",
        "The operator endpoint refused this token (HTTP " + status + "). It is expired, revoked, " +
          "or minted for a different environment. Mint a new one at " + TOKEN_CONSOLE +
          " and restart this server: the token is read from the environment once, at startup. " +
          "Nothing was read or changed."
      );
    }
    if (status === 404) {
      throw new OperatorLaneError(
        "not_deployed",
        "There is no operator endpoint at " + this.url + " (HTTP 404). This build of the console " +
          "does not serve MCP yet, or ANSWERHATCH_OPERATOR_URL points somewhere else. Nothing was " +
          "read or changed."
      );
    }
    if ([301, 302, 303, 307, 308].includes(status)) {
      throw new OperatorLaneError(
        "redirect",
        "The operator endpoint answered " + method + " with a redirect (HTTP " + status + "). An " +
          "authenticated POST is not repeated to a redirect target, so the token was not sent " +
          "again and nothing was read or changed. Point ANSWERHATCH_OPERATOR_URL at the final address."
      );
    }
    const bodyText = await this.#readBody(res);
    if (status >= 400) {
      throw new OperatorLaneError(
        "http_error",
        "The operator endpoint answered " + method + " with HTTP " + status + " and no usable " +
          "message. Nothing was read or changed."
      );
    }
    let data;
    try {
      data = JSON.parse(bodyText);
    } catch {
      throw new OperatorLaneError(
        "protocol",
        "The operator endpoint answered " + method + " with something that is not a JSON-RPC " +
          "response, so it was not read. Check ANSWERHATCH_OPERATOR_URL points at the MCP " +
          "endpoint and not at the console itself."
      );
    }
    if (!data || typeof data !== "object") {
      throw new OperatorLaneError("protocol", "The operator endpoint returned a JSON value that is not a JSON-RPC response.");
    }
    if (data.error) {
      const detail = typeof data.error.message === "string" ? data.error.message : "no message given";
      const code = data.error.code === undefined ? "" : " (code " + data.error.code + ")";
      throw new OperatorLaneError(
        "rpc_error",
        "The operator endpoint refused " + method + ": " + detail + code + ". Nothing was read or changed."
      );
    }
    if (!data.result || typeof data.result !== "object") {
      throw new OperatorLaneError("protocol", "The operator endpoint returned neither a result nor an error.");
    }
    return data.result;
  }

  async #readBody(res) {
    if (typeof res.text === "function") return await res.text();
    return JSON.stringify(await res.json());
  }

  #callResult(result) {
    const blocks = Array.isArray(result.content) ? result.content : [];
    const secrets = secretValues(this.env);
    const scrubbed = blocks.map((block) =>
      block && typeof block.text === "string" ? { ...block, text: scrubSecrets(block.text, secrets) } : block
    );
    const out = {
      content: scrubbed.length
        ? scrubbed
        : [{ type: "text", text: "The operator endpoint returned no content for that call." }],
    };
    if (result.isError === true) out.isError = true;
    if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
    return out;
  }

  /** Record one published tool and whether it will be served. Returns true for
   * the tools that are served, which is what listTools caches as `listed`. */
  #remember(tool) {
    const remoteName = typeof tool?.name === "string" ? tool.name.trim() : "";
    if (!remoteName) {
      this._skipped.push({ name: "(unnamed)", reason: "the endpoint listed a tool with no name" });
      return false;
    }
    const exposed = this.exposedName(remoteName);
    if (this.reserved.has(exposed)) {
      this._skipped.push({ name: exposed, reason: "that name already belongs to another lane; set ANSWERHATCH_OPERATOR_PREFIX to serve it anyway" });
      return false;
    }
    if (this._exposed.has(exposed)) {
      this._skipped.push({ name: exposed, reason: "the endpoint listed it twice" });
      return false;
    }
    this._exposed.set(exposed, remoteName);
    return true;
  }

  /** The scope the console states about this token, if it states one. Read
   * from the response rather than inferred from which tools appeared, so the
   * status tool cannot claim a token is read-only because it happened to see
   * no write tools. The convention is `_meta.scope` on the `tools/list` result. */
  #scopeOf(result) {
    const scope = result?._meta?.scope;
    return typeof scope === "string" && scope.trim() ? scope.trim() : "";
  }

  #toLaneError(err) {
    if (err instanceof OperatorLaneError) return err;
    if (err instanceof UnsafeUrlError) return new OperatorLaneError("blocked", err.message);
    if (err instanceof UnresolvableHostError) {
      return new OperatorLaneError("unreachable", "The operator endpoint host could not be resolved: " + err.message);
    }
    if (err instanceof RequestTimeoutError) {
      return new OperatorLaneError("timeout", "The operator endpoint did not answer within " + this.timeoutMs + " ms.");
    }
    return new OperatorLaneError(
      "unreachable",
      "The operator lane could not complete the request: " + (err?.message ?? String(err))
    );
  }
}

let bridge = null;

/**
 * The one bridge for this stdio session, built lazily so importing this module
 * cannot touch the network or fail on a missing token.
 *
 * `reservedNames` is read on the build only: the lane's names are decided once,
 * and a later caller passing a different list would silently disagree with the
 * server that is already registered.
 */
export function getOperatorBridge({ reservedNames = [] } = {}) {
  if (bridge === null) {
    if (!operatorEnabled()) return null;
    bridge = new OperatorBridge({ reservedNames });
  }
  return bridge;
}

/** Forget the bridge and the argv switch. Exported for tests and for a
 * configuration change, which for a token means a restart anyway. */
export function resetOperatorBridge() {
  bridge = null;
  cliRequested = false;
}
