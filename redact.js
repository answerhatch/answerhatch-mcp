// The one list of strings that must never reach a transcript.
//
// Every lane writes tool output that an agent pastes into a conversation, and
// a credential that appears there is gone. Each lane scrubs its own output, so
// the list of what counts as a credential lives here rather than being
// duplicated per lane: a new secret is added once and every lane scrubs it.

/** Every secret value this process holds, from the environment plus anything
 * the caller holds in memory (a session token from a login call, say). Blank
 * values are dropped, so a token that failed to scrub cannot mask text. */
export function secretValues(env = process.env, extra = []) {
  const values = [
    env.ANSWERHATCH_OPERATOR_TOKEN,
    env.ANSWERHATCH_TOKEN,
    env.SHOPIFY_STOREFRONT_TOKEN,
    ...extra,
  ];
  return values.filter((value) => typeof value === "string" && value.length > 0);
}

/** Replace every occurrence of each secret with a fixed marker. Applied to
 * outbound tool text, including a response body that echoes a header back. */
export function scrubSecrets(text, values = []) {
  let out = String(text);
  for (const secret of values) out = out.split(secret).join("[redacted]");
  return out;
}
