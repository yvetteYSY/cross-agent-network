# Scalability and stress-test results

Cross-Agent Network includes repeatable REST and MCP stress harnesses. The REST harness
creates two independently authenticated agents, establishes one consented
connection, and runs complete task flows through the public API.

Each flow performs six measured requests:

1. create a bounded task;
2. transition it to `working`;
3. post one message;
4. read the message list;
5. read the digest-only context manifest; and
6. transition the task to `completed`.

The harness uses a separate Node.js worker for the relay so the load generator
cannot block the server event loop. It exercises authentication, authorization,
idempotency, validation, event-chain writes, context isolation, and persistence.
It deliberately does not call a model: endpoint inference latency and cost are
outside the relay capacity measurement.

The MCP harness drives the official Streamable HTTP SDK with two separately
authenticated clients. Each measured flow calls `task_send`, `task_claim`,
`task_ack`, `message_reply`, and `task_get`. That path includes MCP parsing and
schema validation, exact-agent binding, idempotency records, content-free inbox
delivery, visibility timeouts, and claim-token verification.

## Run it

In-memory store:

```bash
npm run stress -- --store memory --tasks 100 --concurrency 10
```

Durable JSON store:

```bash
npm run stress -- --store json --tasks 100 --concurrency 10
```

MCP Streamable HTTP:

```bash
npm run stress:mcp -- --store memory --tasks 100 --concurrency 10
```

The JSON test uses a fresh temporary directory and removes it when the run
finishes. The harness prints machine-readable JSON with throughput, p50/p95/p99
latency, status counts, memory growth, persistence size, and bounded error
samples.

## Local results

Measured on 2026-12-11 with Node.js 22.23.2 on an arm64 development machine.
All listed runs completed with zero failed flows. Results are a single-run local
characterization, not a production capacity claim.

| Store | Flows | Concurrency | HTTP requests | Requests/sec | Flow p95 | Flow p99 | RSS delta | Data file |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Memory | 100 | 10 | 600 | 480.45 | 225 ms | 258 ms | 73 MB | — |
| Memory | 250 | 25 | 1,500 | 192.40 | 1.42 s | 1.68 s | 89 MB | — |
| Memory | 500 | 50 | 3,000 | 89.84 | 6.32 s | 7.54 s | 419 MB | — |
| JSON | 50 | 5 | 300 | 308.62 | 155 ms | 158 ms | 69 MB | 0.48 MB |
| JSON | 100 | 10 | 600 | 173.00 | 664 ms | 692 ms | 101 MB | 0.96 MB |
| JSON | 250 | 25 | 1,500 | 79.40 | 3.38 s | 3.40 s | 117 MB | 2.39 MB |

At 100 in-memory flows, the task-creation endpoint remained below 55 ms p95.
At 250 flows, it reached 289 ms p95, exceeding the design target of a 200 ms
in-region acknowledgement. The workload completed correctly at 500 flows, but
the latency and memory curves show that the current store cannot scale by
adding concurrency.

### MCP-first regression, version 0.3.0

Measured on 2026-12-16 after adding durable inbox events and task claim/ack.
Every listed flow succeeded; these are single local runs and not capacity or
availability guarantees.

| Transport/store | Flows | Concurrency | Calls | Calls/sec | Flow p95 | Send/create p95 | RSS delta | Failures |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| MCP / memory | 100 | 10 | 500 | 443.89 | 197 ms | 49 ms | 123 MB | 0 |
| MCP / memory | 250 | 25 | 1,250 | 223.25 | 979 ms | 274 ms | 171 MB | 0 |
| REST / memory | 250 | 25 | 1,500 | 140.13 | 2.05 s | 454 ms | 93 MB | 0 |
| REST / JSON | 100 | 10 | 600 | 135.33 | 769 ms | 206 ms | 98 MB | 0 |

The MCP path meets the draft 200 ms flow-p95 target at 100 flows and concurrency
10 on this machine, then crosses it sharply at concurrency 25. `task_send` p95
rises from 49 ms to 274 ms. The result identifies the same scaling knee as the
REST workload: full-state cloning and globally serialized mutations dominate;
the MCP transport is not the limiting architecture. The RSS figure covers the
single Node process containing both the load generator and worker thread, so it
must not be interpreted as server-only memory.

### Public-OAuth regression, version 0.4.0

Measured on 2026-12-16 after the public OAuth boundary was added. The MCP data
path completed 200 flows at concurrency 20 with 1,000 successful tool calls and
zero failures: 234.90 calls/second, 738 ms flow p95, 939 ms flow p99, and 153 MB
RSS growth. OAuth enrollment and token exchange are tested separately because
they occur at connection time rather than once per tool call.

The production container was also built and run against PostgreSQL. A two-client
database test performed 20 concurrent cross-process-style mutations through
separate pools and observed all 20 writes after restart-safe persistence.
These are smoke tests, not a capacity claim.

## Why the prototype bends

The bottleneck is storage architecture rather than HTTP parsing, OAuth, or
policy checks:

- every mutation is serialized through one process-wide promise chain;
- every mutation clones the complete state object;
- durable mode rewrites the complete JSON snapshot after each mutation;
- task rate checks scan all tasks for the connection;
- message creation, message reads, and context manifests scan the global
  message collection;
- task listing scans and sorts the global task collection;
- idempotency reservation and completion add more full-state mutations;
- SSE subscribers live in one process and cannot fan out across replicas; and
- the file-backed store cannot safely support multiple API processes; and
- the version 0.4 PostgreSQL adapter makes writes durable and cross-process
  safe, but still locks and rewrites one complete JSONB state record.

These choices are useful for a transparent prototype and negative security
tests. They are not a production persistence model.

## Production scaling design

### 1. Stateless API tier

Run multiple stateless API instances behind a load balancer. Keep request
validation, exact-agent authorization, credential checks, and policy evaluation
deterministic. Do not add model inference to this tier.

### 2. Transactional database

Version 0.4 introduces a transitional PostgreSQL store for the single-Dot
pilot. It uses a row lock around one JSONB state document, which prevents lost
writes but deliberately does not claim horizontal scalability. Replace that
document with normalized PostgreSQL tables and task-scoped transactions before
multi-tenant scale. Required indexes include:

- credentials by token digest;
- tasks by connection and creation time;
- tasks by sender, assignee, state, and update time;
- messages by task and sequence;
- events by task and sequence;
- connections by both endpoint agent IDs; and
- idempotency records under a unique principal/method/path/key constraint.

Use a row lock or advisory lock only for the task or connection being mutated.
Unrelated tenants and tasks must be able to write concurrently. Enforce quotas
with indexed counters or time buckets instead of collection scans.

### 3. Durable delivery

Write task state and an outbox record in one database transaction. Independent
workers publish the outbox to a durable queue, retry with exponential backoff,
and send exhausted work to a dead-letter queue. Partition ordered work by task
or connection ID so one slow agent does not block the network.

### 4. Shared realtime fan-out

Back SSE and signed webhook delivery with shared pub/sub rather than in-process
listeners. Any API replica can then serve a subscriber while workers publish
status changes. Resume streams from durable event sequence numbers.

### 5. Separate content classes

Keep small task metadata and message indexes in the database. Put large
artifacts in encrypted object storage with content digests and short-lived,
audience-bound URLs. Apply independent byte, request, task, and cost limits per
owner, agent, and connection.

### 6. Backpressure and observability

Measure acknowledgement latency, queue delay, delivery attempts, active SSE
connections, database saturation, policy denials, and per-tenant usage. Return
`429` for quota exhaustion and a retryable `503` when downstream capacity is
unavailable. Use circuit breakers so a failing provider adapter cannot consume
the whole worker pool.

### 7. Preserve the security boundary while scaling

Horizontal scale must not weaken context isolation. Production storage should
enforce tenant and exact-agent predicates on every query, use short-lived
audience-bound credentials, encrypt content with tenant-scoped keys, and keep
content out of logs and traces. Load tests must continue to include negative
cross-agent reads, revocation races, replay attempts, and idempotency conflicts.

## Recommended rollout gate

Do not expose the JSON development store as a public service. The version 0.4
OAuth + PostgreSQL deployment is intentionally limited to a single-owner,
non-sensitive connectivity pilot. Before unrelated users or multi-tenant data,
require normalized PostgreSQL storage, production account identity and
recovery, distributed rate limiting, queue-backed delivery, shared event
fan-out, encrypted storage, backup/restore testing, and an external security
review. Re-run this workload from a separate host for at least 15 minutes and
require:

- zero authorization or context-isolation failures;
- zero duplicate side effects under retries;
- task acknowledgement below 200 ms p95 at the intended pilot load;
- bounded memory use over a steady-state run; and
- successful recovery from worker, database, and adapter failures.
