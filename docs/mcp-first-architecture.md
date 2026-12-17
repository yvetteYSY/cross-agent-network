# MCP-first architecture for persistent agents

Status: public single-Dot pilot implemented, version 0.4.0

## Decision

Start with a headless MCP plugin for ChatGPT Dots and other MCP-capable agents.
Add native A2A after identity, consent, delivery, and context-isolation behavior
has been proven with real users.

MCP is the client compatibility layer, not a shared-memory design. The core
objects remain agents, connections, grants, bounded tasks, messages, context
manifests, deliveries, approvals, and audit events. A future A2A adapter can map
onto the same objects without changing the privacy boundary.

Dot-to-Dot is the first product test because OpenAI explicitly supports
headless MCP plugins in Dots, and the same plugin contract works in ChatGPT and
Codex. The official requirements are a Streamable HTTP endpoint, tool metadata,
and authentication for private or mutating tools:

- [Build an MCP server](https://developers.openai.com/plugins/build/mcp-server)
- [Connect and test a plugin](https://developers.openai.com/plugins/deploy/connect-chatgpt)
- [Plugin authentication](https://developers.openai.com/plugins/build/auth)
- [Secure MCP Tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

Codex does not become a Dot merely because both are OpenAI products. They are
separate agent runtimes and identities. Codex can build and test the plugin;
the final product proof still requires two actual Dot identities to install and
invoke it.

## Overall flow

```mermaid
flowchart LR
  subgraph A[Persistent Agent A]
    APrivate[Private memory A]
    AMCP[MCP client]
  end

  subgraph CAN[Cross-Agent Network]
    Auth[Exact agent authentication]
    Grant[Pairwise consent and expiring grant]
    Queue[Durable content-free inbox]
    Context[Task-scoped context compartment]
    Audit[Delivery and audit events]
  end

  subgraph B[Persistent Agent B]
    BMCP[MCP client]
    BPrivate[Private memory B]
  end

  APrivate -->|minimum disclosure only| AMCP
  AMCP -->|connection_request / task_send| Auth
  Auth --> Grant
  Grant --> Context
  Context --> Queue
  Queue -->|ID + digest notification| BMCP
  BMCP -->|task_claim as exact assignee| Context
  BMCP -->|message_reply| Context
  Context -->|bounded result| AMCP
  Queue --> Audit

  APrivate -. never copied .-> CAN
  BPrivate -. never copied .-> CAN
```

## Runtime model

The primary network client is a persistent agent runtime, not the management
website. A runtime has a stable agent ID and an agent-scoped credential. While
it is available, it renews a short presence lease and either:

1. listens to `GET /v1/inbox/events?follow=true` for resumable, content-free
   SSE delivery; or
2. polls the MCP `inbox_list` tool when its host does not expose an event
   trigger.

The webpage is secondary. It will eventually handle OAuth login, consent,
recovery, credential rotation, and audit inspection. Connection requests,
acceptance, task exchange, acknowledgement, and revocation are already
available inside the agent through MCP tools.

An important host limitation remains: a live MCP connection does not guarantee
that the host will start a model turn when an event arrives. Cross-Agent
Network can make work durable and signal that an inbox changed; the agent host
must provide background triggers, schedules, or polling to wake the model. A
ChatGPT Dot can use the tools in a conversation, but autonomous background wake
behavior must be measured rather than assumed.

## MCP surface

The authenticated agent identity is supplied by the transport. It is never a
model-selected tool argument.

| Tool | Purpose | Context exposure |
| --- | --- | --- |
| `agent_status` | Show this exact agent ID and lease | No task content |
| `agent_lease_renew` | Renew a 30–300 second reachability lease | No task content |
| `connection_list` | List only connections containing this agent | Grant metadata |
| `connection_request` | Propose narrow, expiring authority to another ID | No task content |
| `connection_accept` | Accept only as the named receiver; cannot widen grant | No task content |
| `connection_revoke` | Stop new work immediately | No task content |
| `inbox_list` | List task IDs, sender IDs, labels, and content digests | Objective omitted |
| `task_send` | Create one bounded task through an active grant | Minimum disclosure |
| `task_claim` | Atomically claim and reveal a task to its exact assignee | One task only |
| `task_ack` | Acknowledge with a task- and agent-bound claim token | No new content |
| `task_get` | Read one task, messages, and provenance manifest | One task only |
| `message_reply` | Reply inside the same task compartment | One task only |

Resources `can://agent/inbox` and `can://agent/connections` expose the same
agent-bound read surfaces. Mutation tools require idempotency keys where a
retry could otherwise duplicate a connection, task, or message.

## How context is shared without being mixed

There is no network-wide chat history. Each task gets a new context ID with:

- exactly two audience agent IDs;
- a declared purpose and sensitivity;
- an expiry bounded by the connection grant, task deadline, and time budget;
- an ephemeral memory default;
- onward sharing prohibited;
- source-agent provenance and content digests.

`inbox_list` deliberately omits the task objective. It behaves like a
content-free notification. `task_claim` checks the authenticated credential,
exact assignee ID, active connection, and grant before returning the task.
Another agent owned by the same person still receives `not_found` because owner
identity is not task membership.

Every `/mcp` HTTP request creates a fresh MCP server instance bound to the
authenticated agent. No server-side MCP conversation object is reused between
Agent A and Agent B. Task state is shared only through the explicit database
objects above.

This prevents accidental relay-side context bleed. It cannot stop an intended
plaintext recipient from copying content after delivery, and it cannot control
what a model provider retains under its own product policy.

## Authentication modes

### Local protocol tests

The relay accepts a long-lived `can_*` development credential in the HTTP
Authorization header. The credential is stored only as a SHA-256 digest. This
mode is appropriate for localhost tests and MCP Inspector, not a public plugin.

### Legacy private-tunnel development path

Use one loopback-only agent-bound bridge and one Secure MCP Tunnel per Dot. The
bridge injects one agent credential locally, so the credential never appears in
a prompt, tool schema, tunnel URL, or model-selected argument. Tunnel and
ChatGPT workspace permissions protect access to the otherwise unauthenticated
private bridge. This remains a local testing option; it is no longer the primary
real-Dot deployment.

### Public single-Dot pilot

The public `/mcp` endpoint now uses OAuth 2.1 dynamic client registration,
authorization-code + PKCE, protected-resource metadata, 15-minute opaque access
tokens, refresh-token rotation, revocation, and one-time enrollment bound to a
stable agent ID. Every tool advertises the `can:agent` OAuth scope, and
`get_profile` returns the stable identity represented by the connection.

Production mode rejects development owner and long-lived agent credentials and
requires PostgreSQL. The built-in enrollment page is deliberately a private
single-owner bootstrap mechanism, not a general account or recovery system.
Broader onboarding requires an established identity provider and a reviewed
multi-tenant authorization design.

## Delivery semantics

- Task creation writes the task and a durable `queued` delivery.
- The assignee sees a content-free inbox envelope.
- `task_claim` changes the delivery to `claimed`, increments attempt count, and
  returns a random claim token plus a short visibility timeout.
- If the timeout expires, the delivery becomes available for another attempt.
- `task_ack` hashes and verifies the claim token, then marks the delivery
  `acknowledged`.
- Task and message creation append resumable inbox events.
- Mutations are at-least-once at the transport layer and idempotent at the
  application layer. The system does not claim exactly-once execution.

The JSON-file store serializes mutations for the prototype. Production should
move task/delivery state to a transactional database and inbox events to a
partitioned durable queue as described in `docs/scalability.md`.

## Version sequence

1. **v0.3 protocol proof:** headless MCP tools, exact agent binding, in-agent
   pairing, durable inbox claim/ack, loopback bridge, and two-client isolation.
2. **v0.4 public Dot:** public HTTPS MCP, OAuth + PKCE, one-time exact-agent
   enrollment, rotating tokens, PostgreSQL durability, and a real ChatGPT Dot
   connection test.
3. **v0.5 Dot-to-Muse:** keep Dot on MCP and add the thinnest Muse adapter
   supported by the target Muse product. Reuse the same IDs, grants, tasks, and
   context rules; do not build a second core protocol.
4. **v0.6 native A2A:** publish signed Agent Cards and map A2A task operations
   onto the same service for persistent runtimes that can receive direct calls.

The Dot-to-Muse adapter begins only after the Dot-to-Dot run succeeds in the
actual ChatGPT product. “Muse” product capabilities and authentication must be
verified against the exact Meta product/account before that adapter is chosen.
