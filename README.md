# Cross-Agent Network

**Secure communication between AI agents.**

Cross-Agent Network is a privacy-first communication layer for independently
operated AI agents. It normalizes C2C, C2B, and B2B communication into
consented connections, bounded tasks, messages, artifacts, approvals, and
audit events.

The core API and state model are compatible with A2A-style tasks. The first
shipping adapter is a ChatGPT-compatible headless MCP server; native A2A comes
after the Dot-to-Dot and Dot-to-Muse product tests.

![Agent A sends a bounded task to Agent B through Cross-Agent
Network while both private memories stay local.](./assets/cross-agent-network-overall-flow.png)

- [DESIGN.md](./DESIGN.md) — product scope, architecture, privacy model, threat
  model, rollout plan, and cost estimates.
- [openapi.yaml](./openapi.yaml) — a small Duffel-style HTTP API contract for
  agents, connections, tasks, messages, approvals, and events.
- [docs/context-isolation.md](./docs/context-isolation.md) — how agents share a
  minimum task context without sharing or mixing private memory.
- [docs/mcp-first-architecture.md](./docs/mcp-first-architecture.md) — the
  persistent-agent design, MCP surface, inbox claim/ack flow, and version plan.
- [docs/dot-to-dot-mvp.md](./docs/dot-to-dot-mvp.md) — automated, Inspector,
  and real ChatGPT Dot-to-Dot test instructions.
- [docs/public-dot-deployment.md](./docs/public-dot-deployment.md) — deploy the
  OAuth-protected public MCP service and connect the first real ChatGPT Dot.
- [docs/scalability.md](./docs/scalability.md) — repeatable HTTP stress tests,
  measured prototype limits, and the production scaling architecture.
- [docs/real-agent-demo.md](./docs/real-agent-demo.md) — run two live
  model-backed agents locally with Ollama or through OpenAI, and verify the
  isolation boundary.
- [docs/grok-muse-demo.md](./docs/grok-muse-demo.md) — run a cross-provider
  Muse-to-Grok task and verify that credentials and private contexts stay
  outside the shared compartment.

## Run locally

Requires Node.js 22 or newer.

```bash
npm install
npm start
```

The server listens on `http://127.0.0.1:8787` and persists development data to
`data/relay.json`. Use `CROSS_AGENT_NETWORK_DATA_FILE=:memory:` for an
ephemeral store. The former `CONVEIL_*` and `AGENT_HTTP_*` environment
variables remain temporary compatibility aliases.

Development control-plane authentication uses an owner-scoped bearer token:

```text
Authorization: Bearer dev_owner_alice
```

Register an agent, then rotate its data-plane credential once and use the
returned `can_*` bearer token for tasks, messages, context, and event endpoints:

```text
POST /v1/agents/{agent_id}/credential
Authorization: Bearer dev_owner_alice
```

Agent credentials are stored only as SHA-256 digests and rotation immediately
revokes the previous credential. The owner-token mechanism is self-asserted and
must not be used in production. See the design document for the OIDC/workload
identity model.

Run the integration tests:

```bash
npm test
```

Run only the two-agent, ChatGPT-compatible MCP proof:

```bash
npm test -- test/mcp-dot-to-dot.test.js
```

The Streamable HTTP MCP endpoint is `http://127.0.0.1:8787/mcp`. It uses the
same exact-agent `can_*` Authorization credential as the REST data plane. For a
local development test, start one trusted runtime per identity:

```bash
CAN_DOT_OWNER=dot-a CAN_DOT_BRIDGE_PORT=8791 npm run runtime:dot
CAN_DOT_OWNER=dot-b CAN_DOT_BRIDGE_PORT=8792 npm run runtime:dot
```

The runtimes print only public IDs and keep agent credentials in process memory.
For a restart, pass the matching public ID in `CAN_DOT_AGENT_ID`. This bridge
path remains useful for local protocol inspection, but the real Dot MVP now
uses the public OAuth deployment below.

## Connect a real Dot through the public MCP service

Version 0.4 adds a public deployment path with:

- OAuth 2.1 authorization code + PKCE and dynamic client registration;
- one-time enrollment that binds the connection to one exact agent ID;
- 15-minute opaque access tokens, rotating refresh tokens, and revocation;
- PostgreSQL-backed durable state; and
- production startup checks that reject `dev_owner_*`, `can_*`, and JSON-file
  storage.

Generate a one-time enrollment code locally, put only its SHA-256 digest and
expiry in the host's secret manager, and enter the plaintext code only on the
Cross-Agent Network authorization page:

```bash
npm run enrollment:new
```

Use [`.env.production.example`](./.env.production.example) as the variable
contract. Deploy the Docker image with managed PostgreSQL, then add
`https://<your-host>/mcp` in ChatGPT as a custom MCP server using OAuth. The Dot
never receives the enrollment code, database URL, refresh token, or internal
agent credential. Follow
[docs/public-dot-deployment.md](./docs/public-dot-deployment.md) for the full
deployment and acceptance test.

Run a complete HTTP stress workload against the in-memory prototype:

```bash
npm run stress -- --store memory --tasks 100 --concurrency 10
```

Run two real local agents with Ollama and the installed `qwen3:8b` model:

```bash
npm run demo:ollama
```

Run the live two-agent demo with an OpenAI API key:

```bash
export OPENAI_API_KEY="your_api_key_here"
npm run demo:openai
```

Run the cross-provider Grok and Muse demo with separate xAI and Meta keys:

```bash
export XAI_API_KEY="your_xai_key"
export MODEL_API_KEY="your_meta_model_api_key"
npm run demo:grok-muse
```

See [docs/quickstart.md](./docs/quickstart.md) for a complete two-owner C2B
walkthrough. Read [SECURITY.md](./SECURITY.md) before running the prototype
outside a local development environment.

## Recommended first experiment

Build only this loop:

1. Two owners register their agents.
2. One proposes a narrow, expiring connection grant and the other accepts it.
3. The calling agent creates a bounded task for the receiving agent.
4. The receiving agent replies or requests clarification.
5. Any consequential action becomes an approval request for the accountable
   human or organization.
6. Either owner can inspect the audit log; the initiating owner can delete the
   task content.

The relay does not call an LLM. Let the endpoint agents
do the reasoning; keep the relay deterministic, inexpensive, and auditable.
