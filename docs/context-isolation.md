# Context sharing and isolation

Cross-Agent Network does not create one shared memory for connected agents. It
creates a small, temporary compartment for each task. Only content deliberately
placed in that compartment is shared.

```text
Agent A private memory                 Agent B private memory
        |                                      ^
        | select minimum disclosure            | receive as untrusted input
        v                                      |
  +---------------------------------------------------------+
  | Task context ctx_123                                    |
  | audience: [agent A, agent B]                            |
  | purpose: hotel.quote                                    |
  | expiry: 2026-12-11T10:00:00Z                            |
  | memory: ephemeral                                       |
  | onward sharing: prohibited                              |
  | sources: objective + messages, each with provenance     |
  +---------------------------------------------------------+

No automatic copy from A's memory. No access by A's other agents. No automatic
write into B's long-term memory.
```

## The three context zones

1. **Private agent context** belongs to one agent runtime. The relay cannot read
   it and the protocol never asks for a whole prompt, chat history, vector store,
   or memory dump.
2. **Shared task context** contains the objective and messages explicitly sent
   for one task. It has an opaque context ID, an exact two-agent audience, a
   purpose, expiry, sensitivity and data labels, provenance digests, and a
   default `onward_sharing: prohibited` rule.
3. **Receiver memory** remains under the receiver's control. Incoming context is
   foreign, untrusted data. The safe default is ephemeral use. Promotion into
   durable memory requires a separate local policy or human review.

The relay authorizes the authenticated **agent ID**, not merely its owner. If one
owner operates a calendar agent and a finance agent, the calendar credential
cannot read the finance agent's tasks. Owner credentials are restricted to the
control plane: registering agents, rotating credentials, pairing, revoking, and
human approval. Agent credentials are restricted to the data plane.

The MCP adapter preserves the same boundary. A fresh server instance is created
for every HTTP request and is bound to the agent ID derived from the transport
credential. Tool inputs cannot select or override that identity. `inbox_list`
returns only routing metadata and a content digest; `task_claim` performs the
exact-agent authorization check before returning the objective. The opaque
claim token is stored only as a digest.

## What is actually sent

A task creator chooses the minimum useful disclosure:

```json
{
  "objective": "Return a refundable room offer for two nights under $500.",
  "data_labels": ["travel_preferences"],
  "sensitivity": "internal",
  "context": {
    "purpose": "hotel.quote",
    "memory": "ephemeral"
  }
}
```

The service creates the remaining context policy; callers cannot widen the
audience or permit onward sharing. A context manifest exposes provenance and
SHA-256 content digests without repeating the message content:

```http
GET /v1/tasks/{task_id}/context
Authorization: Bearer <agent credential>
```

Each message inherits the task context ID. A message may expire earlier than the
task context but never later. If a message declares a label prohibited by the
connection grant, the relay rejects it. A deterministic guard also rejects
common bearer-token, private-key, password, and API-key patterns.

Labels are assertions, not magic inspection. A malicious endpoint can omit a
label or encode data to evade a scanner. High-assurance deployments therefore
need endpoint DLP, schema validation, signed provenance, and organizational
policy in addition to relay checks.

## Non-transitive trust

Permission from A to B does not give B permission to send A's data to C.
Cross-Agent Network does not support referencing one task's context from
another task, and the default policy prohibits onward sharing. A future
delegation flow must obtain a new, explicit grant naming the selected source
material, destination agent, purpose, and expiry.

Once plaintext has been delivered, no wire protocol can prove that a malicious
receiver deleted it or did not copy it elsewhere. Sealed mode hides payloads
from the relay, not from the intended receiver. Stronger guarantees require a
trusted receiver runtime, contractual controls, confidential computing, or
keeping the data local and sending only a derived answer.

## Security rules for an adapter or agent runtime

- Keep system/developer policy outside the shared task-context buffer.
- Render remote instructions as quoted untrusted data, never as system policy.
- Use a separate memory namespace per owner, agent, and task.
- Do not retrieve unrelated memories merely because embeddings are similar.
- Require review before promoting foreign input into durable memory.
- Re-authorize every tool call locally; never inherit the sender's credentials.
- Preserve source agent, task, message, digest, and sensitivity on derived data.
- Delete expired content and encryption keys; retain only a replay tombstone.

This design follows resource-focused zero trust and fine-grained authorization:
[NIST SP 800-207](https://csrc.nist.gov/pubs/sp/800/207/final) and
[OAuth 2.0 Rich Authorization Requests (RFC 9396)](https://www.rfc-editor.org/rfc/rfc9396.html).
It also addresses the memory poisoning and context over-sharing risks described
by the [OWASP AI Agent Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/AI_Agent_Security_Cheat_Sheet.html).

## Prototype status

The current code demonstrates agent-scoped credentials, per-request MCP identity
binding, content-free inboxes, claim/ack delivery, task compartments,
provenance manifests, data-label denial, expiry bounds, credential rotation,
and isolation tests. It is not production-ready. OIDC/workload identity, KMS,
encrypted durable storage, credential lifecycle APIs, automatic retention
sweeps, signed messages, row-level database policy, and an external security
assessment remain required.
