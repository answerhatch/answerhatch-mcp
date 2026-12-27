# Releasing 0.3.0 (owner steps)

Nothing here has been run. npm currently has 0.2.0; 0.3.0 is not published.

1. Merge the PR and pull main.
2. Confirm: `npm ci && npm test && npm pack --dry-run`.
3. Publish to npm (needs the owner's npm login and 2FA):
   `npm publish --access public`
4. Tag: `git tag v0.3.0 && git push origin v0.3.0`
5. Publish to the official MCP registry. The `io.github.answerhatch/...` name requires logging in as a GitHub account that owns the `answerhatch` org:
   `mcp-publisher login github`
   `mcp-publisher publish`
   Run `mcp-publisher validate` first and fix any schema complaint; the `$schema` date in server.json was written from memory and may need bumping.
6. Optional directories (each is a form or PR, none is automatic): Smithery, mcp.so, PulseMCP, Glama. Use the README and server.json description.
