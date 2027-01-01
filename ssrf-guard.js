// The network boundary for every outbound call this server makes.
//
// Node fetch will follow a redirect to 169.254.169.254 without complaint,
// which is where a cloud box keeps its credentials, and a catalogue feed URL
// is text an operator pasted from somewhere. So resolve first, refuse any
// address that is not publicly routable, and re-check every hop by following
// redirects here rather than letting fetch do it blind.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export const DEFAULT_TIMEOUT_MS = 8000;

/** Thrown for a URL this server will not fetch, and for a query body that
 * would make it a write client. Never surfaced verbatim as a crash: the tool
 * layer turns it into a `blocked` answer. */
export class UnsafeUrlError extends Error {}

/** A host that has no address, or a resolver that would not answer. That is a
 * store that cannot be reached right now, which is a different answer from a
 * store this server refuses to talk to, and the widget has to tell them apart. */
export class UnresolvableHostError extends Error {}


function timeoutMs(env = process.env) {
  const raw = Number(env.ECOMMERCE_HTTP_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 250 && raw <= 60000 ? raw : DEFAULT_TIMEOUT_MS;
}

/** A call this server made passed its own deadline. Separate from a refusal:
 * "too slow" and "not allowed" are different answers, and only one of them
 * means the operator should change a setting. */
export class RequestTimeoutError extends Error {}

/** Every outbound call carries a deadline: a store that hangs must not hang
 * the agent's turn with it. */
export async function httpFetch(url, init = {}, { fetchImpl = globalThis.fetch, timeout } = {}) {
  if (typeof fetchImpl !== "function") throw new UnsafeUrlError("no fetch implementation available");
  return fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout ?? timeoutMs()) });
}

/**
 * Fetch with a deadline whose timer is always cancelled afterwards.
 *
 * `AbortSignal.timeout(ms)` is the obvious one-liner, and its timer is unref'd,
 * which is right for a process that may want to exit. It stays armed for its
 * whole window after the call settles though, so on a stdio server that lives
 * as long as the agent's session it is a dead timer per call, and in a test
 * file it is the thing that makes Node 20 and 22 wait on a promise that already
 * resolved. So own the timer, clear it in the finally, and unref it so a call
 * that hangs cannot keep the process alive either.
 */
export async function fetchWithDeadline(url, init = {}, { fetchImpl = globalThis.fetch, timeout } = {}) {
  if (typeof fetchImpl !== "function") throw new UnsafeUrlError("no fetch implementation available");
  const ms = Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new RequestTimeoutError("the call's own deadline of " + ms + " ms fired"));
  }, ms);
  timer.unref?.();
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) {
      const reason = controller.signal.reason;
      if (reason instanceof RequestTimeoutError) throw reason;
      throw new RequestTimeoutError("the call's own deadline of " + ms + " ms fired");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Everything a catalogue feed must never be pointed at: loopback, private and
// link-local space, the cloud metadata addresses, and the IANA reserved blocks.
const V4_NOT_PUBLIC = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 16],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function v4ToInt(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3];
}

function v4IsPublic(ip) {
  const asInt = v4ToInt(ip);
  if (asInt === null) return false;
  for (const [base, bits] of V4_NOT_PUBLIC) {
    const shift = 32 - bits;
    if (Math.floor(asInt / 2 ** shift) === Math.floor(v4ToInt(base) / 2 ** shift)) return false;
  }
  return true;
}

function v6IsPublic(ip) {
  const s = ip.toLowerCase().split("%")[0];
  if (s === "::" || s === "::1") return false;
  // Both mapped (::ffff:a.b.c.d) and the deprecated IPv4-compatible form carry
  // a v4 address at the end, and that address is the one that matters.
  if (s.includes(".")) {
    const inner = s.slice(s.lastIndexOf(":") + 1);
    return isIP(inner) === 4 ? v4IsPublic(inner) : false;
  }
  const groups = s.split(":");
  const first = parseInt(groups[0] || "0", 16);
  if (!Number.isFinite(first)) return false;
  if ((first & 0xfe00) === 0xfc00) return false; // unique local, fc00::/7
  if ((first & 0xffc0) === 0xfe80) return false; // link-local, fe80::/10
  if ((first & 0xff00) === 0xff00) return false; // multicast, ff00::/8
  if (/^2001:0?db8:/i.test(s)) return false; // documentation, 2001:db8::/32
  if (/^2001:/i.test(s)) {
    // 2001:0000::/32 is Teredo, which tunnels around every check above, so the
    // second word must be zero. Refuse the range rather than decode the
    // obfuscated inner address; 2001:2:: and friends are ordinary space.
    const second = groups[1] === "" || groups[1] === undefined ? 0 : parseInt(groups[1], 16);
    if (!Number.isFinite(second) || second === 0) return false;
  }
  if (/^2002:/i.test(s)) {
    // 6to4 carries an IPv4 address in groups 2 and 3, so check that address.
    const a = parseInt(groups[1] || "", 16);
    const b = parseInt(groups[2] || "", 16);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    return v4IsPublic([a >> 8, a & 255, b >> 8, b & 255].map((n) => n & 255).join("."));
  }
  return true;
}

export function isPublicAddress(ip) {
  const family = isIP(String(ip).split("%")[0]);
  if (family === 4) return v4IsPublic(String(ip).split("%")[0]);
  if (family === 6) return v6IsPublic(String(ip).split("%")[0]);
  return false;
}

/** Loopback and nothing else: 127.0.0.0/8 and ::1. This is the one range an
 * operator may point the operator lane at while developing the endpoint on the
 * same machine, and it is deliberately not the same thing as "private", which
 * stays refused whatever the caller asks for. */
export function isLoopbackAddress(ip) {
  const s = String(ip).split("%")[0];
  const family = isIP(s);
  if (family === 4) return s.startsWith("127.");
  if (family === 6) return s === "::1" || /^::ffff:127\./i.test(s);
  return false;
}

/** The three spellings of this machine a local URL actually uses. Checked
 * before DNS, so it can only ever relax the scheme, never the address test:
 * a host that calls itself localhost and resolves elsewhere is still refused
 * by the address check below. The isIP guard is what stops a registered domain
 * such as 127.com from reading as loopback. */
export function isLoopbackHostName(host) {
  const h = String(host).toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(h) === 4) return h.startsWith("127.");
  return h === "localhost" || h === "::1";
}

/** Reject anything this server must not fetch: not https, credentials in the
 * URL, or a host that resolves to a private, link-local or reserved address.
 *
 * `allowLoopback` is the developer switch for the operator lane and nothing
 * else. It widens exactly two things: loopback may be plain http (a local dev
 * server has no certificate), and loopback addresses are acceptable. Public
 * addresses stay allowed as before and every other non-public range stays
 * refused, so switching it on cannot open the metadata address or the
 * private ranges. */
export async function assertPublicHttpsUrl(rawUrl, { lookupImpl = dnsLookup, label = "feed URL", allowLoopback = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError(label + " is not a valid URL, so it was not fetched");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const localDev = allowLoopback && isLoopbackHostName(host);
  if (url.protocol !== "https:" && !(localDev && url.protocol === "http:")) {
    throw new UnsafeUrlError(label + " must be https, so it was not fetched");
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError(label + " must not carry credentials, so it was not fetched");
  }
  if (!host) throw new UnsafeUrlError(label + " has no host, so it was not fetched");
  const acceptable = allowLoopback
    ? (ip) => isPublicAddress(ip) || isLoopbackAddress(ip)
    : isPublicAddress;
  const notAcceptable = allowLoopback ? "not a public or loopback address" : "not a public address";
  if (isIP(host)) {
    if (!acceptable(host)) {
      throw new UnsafeUrlError(label + " points at " + host + ", which is " + notAcceptable);
    }
    return url;
  }
  let records;
  try {
    records = await lookupImpl(host, { all: true, verbatim: true });
  } catch {
    throw new UnresolvableHostError("host " + host + " could not be resolved, so nothing was fetched");
  }
  const addresses = Array.isArray(records) ? records.map((r) => r.address) : [records?.address];
  const usable = addresses.filter(Boolean);
  if (!usable.length) throw new UnresolvableHostError("host " + host + " has no address records, so nothing was fetched");
  // Plain http is allowed for a host that calls itself localhost, and only if
  // that name really resolves to this machine. A resolver or an /etc/hosts edit
  // that answers with a public or private address gets refused rather than a
  // bearer token in the clear.
  if (localDev && url.protocol === "http:") {
    const notLoopback = usable.find((ip) => !isLoopbackAddress(ip));
    if (notLoopback) {
      throw new UnsafeUrlError(
        label + " is plain http and host " + host + " resolves to " + notLoopback + ", which is not loopback, so it was not fetched"
      );
    }
  }
  const privateAddress = usable.find((a) => !acceptable(a));
  if (privateAddress) {
    throw new UnsafeUrlError(
      label + " host " + host + " resolves to " + privateAddress + ", which is " + notAcceptable
    );
  }
  return url;
}

/** https GET, redirect by redirect, with the address check repeated on every
 * hop so a public host cannot bounce us to a private one. */
export async function safeHttpsGet(url, { fetchImpl, lookupImpl, maxHops = 3, timeout, label = "feed URL" } = {}) {
  let next = url;
  for (let hop = 0; ; hop++) {
    await assertPublicHttpsUrl(next, { lookupImpl, label });
    const res = await httpFetch(next, { redirect: "manual", headers: { accept: "application/json" } }, { fetchImpl, timeout });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      if (hop >= maxHops) throw new UnsafeUrlError(label + " redirected more than " + maxHops + " times");
      const location = typeof res.headers?.get === "function" ? res.headers.get("location") : null;
      if (!location) throw new UnsafeUrlError(label + " redirected without saying where to");
      next = new URL(location, next).toString();
      continue;
    }
    return res;
  }
}

/** Both Shopify and a JSON feed can answer with a body that is not JSON, and
 * a body that is not JSON has no facts in it, so read it leniently here and
 * let the caller report it as `unavailable`. */
export async function readJson(res) {
  try {
    const body = typeof res.text === "function" ? await res.text() : await res.json();
    return { ok: true, data: typeof body === "string" ? JSON.parse(body) : body };
  } catch {
    return { ok: false };
  }
}
