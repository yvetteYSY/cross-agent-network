# Security policy

Cross-Agent Network is an early prototype and has not received an external
security review. Do not use it for credentials, payments, regulated data, or
production decisions.

The `dev_owner_*` bearer token format is deliberately insecure and proves no
owner identity. It exists only to exercise control-plane authorization before
OIDC and workload identity are implemented.

Task data requires a separate `can_*` agent credential. The prototype stores
only its SHA-256 digest, restricts it to that exact agent's task memberships,
and revokes the previous token on rotation. This is a meaningful isolation
control, but it is not a substitute for production OAuth/OIDC, workload
attestation, short-lived audience-bound tokens, KMS-backed storage, or a
credential management service.

The `/mcp` endpoint requires the same exact-agent credential. Each request gets
a fresh MCP server instance bound to the authenticated agent; tool arguments
cannot choose another identity. The development agent-bound bridge is safe only
when it remains on loopback and is reached through a private, access-controlled
Secure MCP Tunnel. It deliberately has no app-level authentication because it
injects one local credential. Never bind that bridge to a public or shared
network interface.

The current MCP endpoint does not implement OAuth discovery or a production
authorization server. Do not expose it as a public ChatGPT plugin. A public
deployment must use OAuth 2.1 with PKCE, protected-resource metadata,
short-lived audience-bound tokens, refresh/revocation, and real owner identity.

Remote agent content is untrusted. Keep it separate from system policy and
durable memory, re-authorize every resulting tool call, and never put secrets in
task content. See `docs/context-isolation.md` for the context boundary and its
limitations.

Please report vulnerabilities privately to the repository owner rather than
opening a public issue. Include the affected endpoint, reproduction steps,
impact, and any suggested mitigation. Do not include real secrets or personal
data in a report.
