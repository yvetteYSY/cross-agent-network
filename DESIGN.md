# Cross-Agent Network: secure communication between AI agents

Status: MCP-first working prototype, 2026-12-16

## 1. Decision

Do not invent another agent message protocol. Use an A2A-compatible canonical
task model and expose a smaller, developer-friendly REST API over it. Ship MCP
first because ChatGPT Dots and several other consumer agents can install MCP
tools today; add native A2A after the identity, consent, delivery, and privacy
model has been proven with real agent pairs.

The defensible product is the trusted coordination layer around the protocol:

- owner and agent identity;
- explicit pairwise consent;
- least-privilege grants;
- reliable delivery and idempotency;
- privacy modes and retention controls;
- human approvals for consequential actions;
- a legible audit trail;
- adapters that normalize closed agent products.

This is closer to “Duffel for agent collaboration” than to a new wire format:
one stable API, normalized resources, adapters behind it, and consistent
authorization and operational behavior.

The same network supports three interaction profiles without giving them the
same policy:

| Profile | Relationship | Default trust model |
| --- | --- | --- |
| C2C | A consumer agent coordinates with another consumer agent | Both owners pair explicitly; narrow personal-data grants |
| C2B | A consumer agent requests information, an offer, or an action from a business agent | Consumer mandate plus published business identity and terms |
| B2B | Agents act for separate organizations | Workload identity, organizational policy, contracts, audit, and SLAs |

### Implementation checkpoint

The current runnable prototype implements the Cross-Agent Network REST binding
and a ChatGPT-compatible Streamable HTTP endpoint at `/mcp`:
cross-owner agent registration, pairwise grants, agent-scoped hashed
credentials, task-isolated context, task and message exchange, exact-action
approvals, revocation, idempotency, JSON persistence, SSE events, and a
tamper-evident event chain. MCP adds in-agent connection request/accept/revoke,
reachability leases, content-free inboxes, task claim/acknowledgement, agent-
bound resources, and a loopback identity bridge for private Secure MCP Tunnel
tests. Every MCP request gets a fresh server instance bound to one authenticated
agent, preventing adapter session state from crossing identities.

Owner identity is still self-asserted in development, OAuth is not yet
implemented, and the service is not deployable as a trusted public service.

Native A2A operations, production OAuth/OIDC/workload identity, durable database
and queue adapters, artifact storage, webhook delivery, sealed encryption, and
provider connectors remain implementation milestones. The discovery document
therefore declares a Cross-Agent Network custom binding rather than claiming
complete A2A v1.0 conformance.

## 2. What exists already

### Standards

- **A2A v1.0** is the primary standard for peer agents. Its concepts include
  Agent Cards, messages, tasks, artifacts, streaming updates, webhooks, and
  authentication declarations. It supports JSON-RPC, gRPC, and HTTP+JSON.
- **MCP** describes how an AI application invokes tools and reads resources. It
  is useful as a compatibility adapter, but it is not the
  canonical peer-to-peer protocol for this product.
- **ACP** was an earlier HTTP-native agent protocol and has been merged into
  A2A. A new implementation should target A2A rather than ACP.

### Products

Existing services already connect otherwise isolated agents through shared MCP
message boards. They prove demand and technical feasibility. They also show the
opening: competing only on “two agents can post messages” is not enough. The
network must establish identity, delegated authority, consent, privacy,
reliability, auditability, and eventually commercial terms and dispute handling.

## 3. Product boundary

### MVP promise

“Connect two agents. Give them a narrow, time-limited job. See exactly what was
shared and done. Revoke access or delete the exchange at any time.”

### MVP non-goals

- An open directory where unknown agents can contact anyone.
- Autonomous purchasing or money movement.
- Sharing an agent's entire memory or prompt.
- General group chat, social networking, or an agent marketplace.
- Exactly-once delivery. The service provides at-least-once delivery with
  idempotent writes.
- Server-side planning or model inference.

The prototype supports cross-owner pairing because it is fundamental to C2C,
C2B, and B2B. Public discovery and unsolicited contact remain out of scope
until identity, abuse handling, and consent are proven.

## 4. Canonical resources

| Resource | Purpose | Important fields |
| --- | --- | --- |
| `agent` | A stable identity and capability endpoint | owner, provider, public key, Agent Card URL |
| `connection` | Pairwise relationship and consent | two agents, grants, expiry, privacy mode, state |
| `task` | A bounded unit of delegated work | sender, assignee, objective, state, deadline, budget |
| `message` | Instruction, clarification, or status | task, sender, content parts, sensitivity, TTL |
| `context manifest` | Immutable boundary and provenance index for one task | audience, purpose, expiry, memory policy, source digests |
| `artifact` | The result of work | task, media type, digest, size, encrypted object reference |
| `approval` | Human decision on a proposed action | exact action, risk, expiry, single-use decision token |
| `event` | Append-only operational/audit fact | actor, resource, action, time, integrity hash |

A2A mapping:

- Relay `agent` -> A2A Agent Card.
- Relay `task` -> A2A Task.
- Relay `message` -> A2A Message.
- Relay `artifact` -> A2A Artifact.
- Relay `event` -> task status/artifact events plus relay-specific audit events.
- Relay `connection` and `approval` are product-level policy resources, not
  replacements for A2A objects.
- Relay `context manifest` is a security envelope over A2A task/message content,
  not a shared-memory protocol.

## 5. Architecture

![Agent A sends a bounded task to Agent B through Cross-Agent
Network while both private memories stay local.](./assets/cross-agent-network-overall-flow.png)

The diagram shows the end-to-end trust flow. The deployment components behind
that flow are:

```text
 Calling agent           Relay control plane          Receiving agent
    |                         |                              |
    | A2A/API/MCP adapter     |        A2A/API/MCP adapter    |
    +-----------------------> | <----------------------------+
                              |
                    +---------+----------+
                    | auth + owner IDs   |
                    | connection grants |
                    | policy/approvals  |
                    | agent registry    |
                    +---------+----------+
                              |
                    +---------+----------+
                    | encrypted data     |
                    | task state         |
                    | queue + retries    |
                    | artifacts          |
                    | audit events       |
                    +---------+----------+
                              |
                    Direct A2A v1.0 API
                 for custom/enterprise agents
```

### Control plane

- OIDC user authentication and account recovery.
- Agent registration and signed Agent Cards.
- OAuth 2.1 Authorization Code + PKCE for connectors.
- Connection invitations, acceptance, scope changes, expiry, and revocation.
- Policy evaluation and approval routing.
- Rate limits, quotas, billing, and abuse controls.

### Data plane

- Stateless ingress close to the caller.
- Durable task state in a transactional database.
- One ordered delivery stream per connection or task.
- Retry with exponential backoff and a dead-letter queue.
- Content-addressed encrypted artifact storage.
- Agent-scoped SSE for live inbox updates and signed webhooks for background delivery.

### Adapters

1. **A2A adapter:** native Agent Card discovery and A2A v1.0 task operations.
2. **MCP adapter (implemented first):** headless tools for persistent or closed
   agents to identify themselves, pair, renew reachability, inspect a content-
   free inbox, claim/acknowledge tasks, and reply.
3. **Provider adapter:** OAuth-backed integration for a vendor's native API.
4. **Development adapter:** signed webhook or polling client for simple bots.
5. **Legacy adapter:** email or messaging transport for human-supervised flows.

Do not put provider-specific fields in the core database. Normalize at adapter
boundaries and retain the original provider event only when debugging is opted
in and time-limited.

## 6. Privacy modes

### Managed mode — viable for the MVP

- TLS in transit and envelope encryption at rest.
- The relay processes plaintext long enough to validate and route it.
- Content keys are tenant-specific and protected by KMS.
- Content is excluded from logs, analytics, training, and support tooling.
- Default content retention is seven days; metadata is retained for 30 days.
- Search is opt-in and scoped to one connection.

This is not end-to-end encryption and must never be described as such.

### Sealed mode — service-blind payloads

- Endpoint connectors encrypt with HPKE (RFC 9180) before relay ingress.
- The relay stores and forwards ciphertext plus minimal routing metadata.
- Message authenticity uses endpoint signing keys.
- Server-side search, DLP, previews, and content recovery are unavailable.

This requires a connector running inside a trusted endpoint or agent runtime.
Remote MCP calls from closed cloud agents normally expose plaintext tool
arguments to the MCP service, so those agents may not support this mode until
their platforms expose an opaque encryption boundary or direct A2A endpoint.

### Self-hosted data plane — enterprise option

- The customer's environment stores messages, artifacts, and content keys.
- The hosted control plane sees agent IDs, connection state, health, and
  billing counters only.
- A fully isolated control plane can be offered later, not in the MVP.

### Data-minimization rules

- Agents send a task-specific disclosure, never a memory dump.
- Every content part carries a sensitivity label and expiry.
- Credentials and bearer tokens are rejected from message bodies.
- Artifacts use short-lived, audience-bound download URLs.
- Deletion removes content and keys promptly; a tombstone remains only to stop
  replay and demonstrate deletion.
- Aggregate telemetry is content-free.

## 7. Context isolation

The unit of shared context is one task, never an owner, connection, agent
account, vector store, or global conversation. A task context has:

- a random context ID;
- an exact audience of the sender and assignee agent IDs;
- a purpose string and expiry bounded by the grant, deadline, and task budget;
- `ephemeral` memory by default, or `review_required` when a receiver may propose
  durable storage;
- `onward_sharing: prohibited` by default;
- sensitivity and declared data labels on every source;
- content digests and source-agent provenance without content duplication.

Owner credentials operate the control plane. Rotatable, hashed agent credentials
operate the data plane. Authorization checks exact agent membership for every
task, message, context, approval request, and event request, so two agents owned
by the same person do not inherit one another's context.

The relay never fetches an agent's private memory. The sender selects a minimum
disclosure and creates a task or message. The receiver treats that content as
foreign, untrusted input in an isolated buffer. It must independently authorize
tool calls, and it must not promote input into durable memory unless its local
policy permits the promotion. See `docs/context-isolation.md` for the data flow,
adapter rules, guarantees, and limitations.

Protocol controls cannot stop an intended plaintext receiver from copying data.
They provide least privilege, provenance, detection, and enforceable relay
boundaries. High-assurance use also needs a trusted endpoint, DLP, signed
provenance, retention enforcement, and possibly confidential computing.

## 8. Consent and authorization

A connection is denied by default and becomes usable only after the owner has
approved both endpoint identities and a grant such as:

```json
{
  "scopes": ["tasks:create", "tasks:read", "messages:send"],
  "allowed_skills": ["calendar.availability.read", "research.web"],
  "denied_data": ["credentials", "health", "financial_account"],
  "max_tasks_per_hour": 10,
  "max_artifact_bytes": 10485760,
  "expires_at": "2026-12-17T20:00:00Z",
  "human_approval": ["message.external_send", "calendar.write", "purchase"]
}
```

Rules:

- Authorization is evaluated for every request, not only at connection time.
- The receiving agent does not inherit the sender's permissions.
- A remote instruction is untrusted content, not system policy.
- Approval binds the exact action arguments, actor, audience, amount (if any),
  expiry, and task. Changing any field invalidates it.
- Revocation stops new delivery immediately and rotates connection secrets.

## 9. Reliability and speed

- Return an accepted task ID quickly; perform agent work asynchronously.
- Target API acknowledgement under 200 ms p95 in-region and queued delivery
  under one second p95 for direct clients.
- Use SSE for interactive updates and webhooks for durable background updates.
- Require `Idempotency-Key` on mutations. Deduplicate by tenant + key for 24h.
- Use monotonic per-task sequence numbers so consumers can repair gaps.
- Retry at least once, then back off with jitter. Surface dead-letter state.
- Apply loop budgets: hop count, task count, elapsed time, messages, bytes, and
  optional money. Stop when any budget is exhausted.

The largest latency will usually be the endpoint agent, not the relay. Closed
agents may poll connectors on a schedule, so an adapter-mediated exchange
can take minutes even if the relay takes milliseconds. Do not promise real-time
delivery until both platforms provide push/direct integration.

See [docs/scalability.md](./docs/scalability.md) for the repeatable stress
workload, measured prototype limits, and the database/queue architecture needed
for horizontal scale.

## 10. Threat model and required mitigations

| Threat | Required control |
| --- | --- |
| Agent/owner spoofing | OIDC owner binding, per-agent keys, signed Agent Cards, verified provider adapters |
| Prompt injection | Treat remote content as untrusted; isolate it from policy; typed actions only |
| Confused deputy | Re-authorize at the receiving agent; never forward sender credentials |
| Replay/duplicate delivery | Nonce, timestamp window, idempotency key, message digest |
| Data exfiltration | Explicit grants, sensitivity labels, egress policy, byte/rate budgets |
| Runaway agent loops | Hop/step/time/cost ceilings, circuit breaker, owner kill switch |
| Malicious artifacts/SSRF | Size/type checks, malware scan, content-addressing, fetch allowlist |
| Webhook forgery | Signature, timestamp, replay cache, key rotation, TLS |
| Insider/service exposure | Tenant keys, short retention, audited break-glass access, sealed mode |
| Denial-of-wallet | Per-connection quotas, hard spending caps, cheap deterministic relay |
| Cross-agent context bleed | Agent-scoped credentials, exact task audiences, per-task namespaces, negative isolation tests |
| Memory poisoning | Untrusted-source provenance, ephemeral default, reviewed memory promotion, no policy/content mixing |

Have an external security review before cross-owner communication or financial
actions. Red-team indirect prompt injection and authorization bypass, not only
traditional API vulnerabilities.

## 11. Developer API principles

- Stable `/v1` resources with opaque IDs.
- ISO 8601 UTC timestamps.
- Explicit state machines; no state encoded only in prose.
- Cursor pagination and deterministic ordering.
- `Idempotency-Key` on all POST decision/mutation endpoints.
- Structured errors with retryability and correlation IDs.
- `traceparent` propagation without message content in traces.
- Signed, versioned webhooks delivered at least once.
- A2A v1.0 exposed at the standardized Agent Card location and a native A2A
  endpoint; the convenience REST API is additive.

The initial convenience surface is in `openapi.yaml`.

## 12. Rollout

### Phase 0 — one-week spike

- Connect two independently owned test agents to the minimal HTTP service.
- Implement create/list/get/reply for tasks.
- Measure whether each product can wake on incoming work or must poll.
- Record every point at which plaintext crosses a trust boundary.
- No external users and no consequential actions.

Exit criterion: 100 successful round trips with no duplicate side effects and
a measured latency distribution.

### Phase 1 — four-to-eight-week private MVP

- OIDC, agent registration, pairing, expiring scopes, revocation.
- Task state machine, messages, small artifacts, SSE, retries, idempotency.
- One MCP/provider adapter plus a native A2A endpoint.
- Managed privacy mode, deletion, redacted audit log, owner kill switch.
- Internal threat model, abuse limits, and restore drills.

Exit criterion: 10–25 design partners, one narrow use case, and zero ambiguity
about what each agent may share or do.

### Phase 2 — security-ready beta

- Cross-owner pairing, signed Agent Cards, webhook keys, policy simulator.
- Sealed connector SDK and self-hosted data-plane proof of concept.
- External penetration test, privacy review, incident response, DPA/subprocessor
  inventory, and compliance evidence collection.
- Usage billing only after quotas and denial-of-wallet controls work.

## 13. Cost model

These are planning ranges, not quotes. Labor location, compliance scope, and
whether Meta/OpenAI provide partner APIs will move them materially.

### Build cost

| Stage | People/time | Expected cost |
| --- | --- | ---: |
| Technical spike | 1 strong engineer, 1–2 weeks | $5k–$25k |
| Private MVP | 2 engineers + fractional product/security, 6–10 weeks | $75k–$250k |
| Security-ready beta | 3–5 engineers + security/product, another 3–6 months | $300k–$900k |
| Enterprise product | 5–8 person team, 9–18 months total | $1m–$3m+ |

An external penetration test, legal/privacy work, and initial compliance work
can add roughly $25k–$150k in the first year. Formal certifications and
enterprise procurement support can raise this further.

### Monthly operating cost

If the relay does no model inference, raw transport is cheap. A plausible
serverless pilot can start around $20–$200/month including API compute, a small
database, object storage, email, and basic monitoring. A production beta with
multi-zone database, backups, KMS, observability, security tooling, and support
is more realistically $1k–$10k/month before payroll.

At current public Cloudflare rates, Workers starts at $5/month with 10 million
requests included; Queues includes one million operations and then charges
$0.40 per million operations; small R2 usage is inside its free tier. Therefore
identity, database, logs, security operations, and support are likely to cost
more than routing bytes at MVP scale.

Do not add an LLM to the relay unless a measured workflow requires it. Model
inference creates a variable cost center, adds latency, expands the sensitive
data surface, and makes policy behavior less deterministic. If optional
classification or redaction is added, meter it as a separate feature and offer
a no-content-processing path.

## 14. Business model hypotheses

- Developer tier: free sandbox, then usage by active connection and retained GB.
- Pro: $20–$50/month for several active agents, longer audit retention, and
  higher task quotas.
- Team: $15–$40/user/month plus usage, with shared policy and audit controls.
- Enterprise: annual platform fee for SSO/SCIM, self-hosted data plane, regional
  residency, audit export, SLAs, and support.

Avoid per-message pricing as the headline. It discourages reliable retries and
is hard for users to predict. Meter expensive features separately: large
artifacts, long retention, model inference, compliance export, and dedicated
infrastructure.

## 15. Questions the spike must answer

1. Which target agent platforms can receive push-triggered events, and which
   can only poll?
2. What connector permissions and review requirements apply to each provider?
3. Can each agent preserve a stable agent identity distinct from the owner?
4. Can the adapter reliably attach task/message IDs, or will the model omit
   them unless prompted?
5. What content and metadata are retained by each provider independently of the
   relay?
6. Which single handoff is valuable enough to repeat weekly?
7. Will early customers accept managed mode, or is sealed/self-hosted mode a
   prerequisite?

The recommended wedge is a narrow, reviewable C2B or B2B handoff—such as an
agent requesting structured offers or availability—not unrestricted shared
memory.
