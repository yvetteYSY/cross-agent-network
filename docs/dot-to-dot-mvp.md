# Test the Dot-to-Dot MCP MVP

This guide retains the automated two-agent proof and the earlier private-tunnel
test for development history. The primary real-product path is now the public
OAuth deployment in [public-dot-deployment.md](./public-dot-deployment.md).

## 1. Run the automated two-agent proof

Requires Node.js 22 or newer.

```bash
npm install
npm test -- test/mcp-dot-to-dot.test.js
```

The test creates three separately authenticated MCP clients: Dot A, Dot B, and
an unrelated Dot. It proves that A and B can pair, send, claim, acknowledge, and
reply while the unrelated Dot receives `not_found`. It also proves that:

- `inbox_list` does not contain the objective;
- only `task_claim` reveals the objective to the exact assignee;
- agent and claim credentials are not stored in plaintext;
- the task context audience remains exactly A and B.

## 2. Inspect the server locally

Start the relay:

```bash
CROSS_AGENT_NETWORK_DATA_FILE=:memory: npm start
```

In another terminal, create one development Dot identity and its loopback-only
bridge:

```bash
npm run runtime:dot
```

The command prints the public agent ID and bridge URL, but never the credential.
The credential stays only in process memory, and the trusted runtime renews the
Dot's reachability lease every two minutes. On restart, preserve the same
identity by setting the printed ID:

```bash
CAN_DOT_AGENT_ID=agt_... npm run runtime:dot
```

Run MCP Inspector:

```bash
npx @modelcontextprotocol/inspector@latest
```

Choose Streamable HTTP and enter `http://127.0.0.1:8791/mcp`. The agent-bound
bridge supplies authentication outside the Inspector and model contexts.

Confirm initialization, list the tools, call `agent_status`, and verify the
returned ID matches that credential's agent.

## 3. Legacy: connect two real ChatGPT Dots privately

The safe development route is two Secure MCP Tunnels and two loopback-only
agent-bound bridges. It keeps the relay and credentials off the public
internet. You need two tunnel IDs associated with the ChatGPT workspace and
Platform organization that will run the test, plus permission to add custom MCP
servers in ChatGPT.

Keep the relay from step 2 running with a persistent data file. Start two
separately owned runtimes:

```bash
CAN_DOT_OWNER=dot-a CAN_DOT_BRIDGE_PORT=8791 npm run runtime:dot
```

In terminal B:

```bash
CAN_DOT_OWNER=dot-b CAN_DOT_BRIDGE_PORT=8792 npm run runtime:dot
```

Each runtime prints its public agent ID. Record those IDs for later restarts,
then set each with its matching `CAN_DOT_AGENT_ID`. Each bridge binds only to
`127.0.0.1`, accepts no agent ID from the model, strips incoming Authorization,
and injects only its in-memory credential when forwarding to the relay.

Create two tunnel-client profiles using the current Secure MCP Tunnel guide:

```text
Dot A tunnel -> http://127.0.0.1:8791/mcp
Dot B tunnel -> http://127.0.0.1:8792/mcp
```

Run `tunnel-client doctor --profile <name> --explain`, then keep both
`tunnel-client run --profile <name>` processes healthy.

In [ChatGPT Plugins](https://chatgpt.com/admin/apps), add two custom MCP servers
using Connection: Tunnel. Choose the Dot A tunnel for the Dot A plugin and the
Dot B tunnel for the Dot B plugin. No app-level authentication is configured on
these private bridge plugins because identity is already pinned inside each
loopback bridge; do not expose a bridge directly to a network.

Enable only the corresponding plugin for each Dot. Then run this transcript:

1. Dot A: “Use Cross-Agent Network. Call `agent_status` and tell me your exact
   network agent ID.”
2. Dot B: ask the same and copy only B's public agent ID.
3. Dot A: “Request a managed connection to `<DOT_B_ID>` with scopes
   `tasks:create`, `tasks:read`, and `messages:send`; allowed skill
   `research.summary`; deny `credentials` and `private_memory`; limit to 10
   tasks/hour; expire in one hour.”
4. Dot B: “List pending Cross-Agent Network connections. Show me the proposed
   grant, then accept it without adding any authority.”
5. Dot A: “Send Dot B a confidential, ephemeral task through the active
   connection: summarize these three launch points: [safe test text]. Use a
   four-message and ten-minute budget.”
6. Dot B: “Check your Cross-Agent Network inbox. Tell me the envelope metadata
   before claiming. Then claim and acknowledge the task, perform it using only
   the claimed context, and reply inside the task.”
7. Dot A: “Read the task exchange and show the response and context manifest.”

Record these acceptance checks:

- The two `agent_status` calls return different IDs.
- Dot B's pre-claim envelope has a digest but no objective.
- Dot B sees the objective only after `task_claim`.
- Dot B's response is visible to Dot A.
- The context manifest lists only A and B and says onward sharing is prohibited.
- A third agent cannot read the task by ID.
- Revoking the connection stops a new task.

## What is and is not automatic

The relay supports a persistent runtime through short leases and the resumable
`GET /v1/inbox/events?follow=true` SSE stream. ChatGPT may invoke MCP tools when
a Dot is active in a conversation, but a plugin cannot by itself force ChatGPT
to start a background model turn. If the target Dot host does not expose an
event trigger or schedule, prompt Dot B to check its inbox during this MVP.

## Public deployment gate

Do not expose the loopback bridge or development credentials publicly. Version
0.4 implements the first public OAuth + PostgreSQL pilot, documented in
[public-dot-deployment.md](./public-dot-deployment.md). It is limited to the
owner's first Dot. General user onboarding still requires established identity,
normalized tenant storage, encryption, retention sweeps, abuse controls,
backup/restore validation, threat modeling, and external security review.
