import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpServer } from '../src/http.js';
import { createMcpHttpHandler } from '../src/mcp.js';
import { RelayService } from '../src/service.js';
import { JsonStore } from '../src/store.js';

let server;
let baseUrl;
let store;
let requestNumber = 0;
const clients = [];

async function control(owner, method, path, body) {
  requestNumber += 1;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer dev_owner_${owner}`,
      'content-type': 'application/json',
      'idempotency-key': `mcp-control-${String(requestNumber).padStart(8, '0')}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { response, body: text ? JSON.parse(text) : null };
}

async function createAgent(owner, name) {
  const created = await control(owner, 'POST', '/v1/agents', { name, provider: 'openai.dot' });
  assert.equal(created.response.status, 201);
  const credential = await control(owner, 'POST', `/v1/agents/${created.body.id}/credential`);
  assert.equal(credential.response.status, 201);
  return { agent: created.body, token: credential.body.access_token };
}

async function mcpClient(name, accessToken) {
  const client = new Client({ name, version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(client, name, args = {}) {
  const response = await client.callTool({ name, arguments: args });
  return response;
}

async function availablePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function startBoundBridge(accessToken) {
  const port = await availablePort();
  const child = spawn(process.execPath, ['src/mcp-bound-bridge.js'], {
    cwd: new URL('..', import.meta.url),
    env: {
      ...process.env,
      PORT: String(port),
      CAN_RELAY_URL: `${baseUrl}/mcp`,
      CAN_AGENT_TOKEN: accessToken,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Agent bridge did not start: ${output}`)), 5_000);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      if (output.includes('Agent-bound MCP bridge listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Agent bridge exited with ${code}: ${output}`));
    });
  });
  return { child, output: () => output, url: `http://127.0.0.1:${port}/mcp` };
}

before(async () => {
  store = new JsonStore(':memory:');
  const service = new RelayService(store);
  const mcpHandler = createMcpHttpHandler({ service, store });
  server = createHttpServer({ service, store, mcpHandler });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
  await new Promise((resolve) => server.close(resolve));
});

test('two separately authenticated Dot-compatible MCP clients exchange an isolated task', async () => {
  const dotA = await createAgent('eve-a', 'Dot A');
  const dotB = await createAgent('eve-b', 'Dot B');
  const outsider = await createAgent('eve-c', 'Unrelated Dot');
  const clientA = await mcpClient('dot-a-test', dotA.token);
  const clientB = await mcpClient('dot-b-test', dotB.token);
  const clientC = await mcpClient('dot-c-test', outsider.token);

  const tools = await clientA.listTools();
  assert.ok(tools.tools.some((tool) => tool.name === 'connection_request'));
  assert.ok(tools.tools.some((tool) => tool.name === 'task_claim'));

  const statusA = await call(clientA, 'agent_status');
  const statusB = await call(clientB, 'agent_status');
  assert.equal(statusA.structuredContent.agent_id, dotA.agent.id);
  assert.equal(statusB.structuredContent.agent_id, dotB.agent.id);
  assert.notEqual(statusA.structuredContent.agent_id, statusB.structuredContent.agent_id);

  await call(clientA, 'agent_lease_renew', { lease_seconds: 90 });
  await call(clientB, 'agent_lease_renew', { lease_seconds: 90 });

  const expiry = new Date(Date.now() + 3_600_000).toISOString();
  const grant = {
    scopes: ['tasks:create', 'tasks:read', 'messages:send'],
    allowed_skills: ['research.summary'],
    denied_data: ['credentials', 'private_memory'],
    max_tasks_per_hour: 10,
    max_artifact_bytes: 1_000_000,
    human_approval: [],
    expires_at: expiry,
  };
  const requested = await call(clientA, 'connection_request', {
    to_agent_id: dotB.agent.id,
    proposed_grant: grant,
    privacy_mode: 'managed',
    idempotency_key: 'dot-a-connect-dot-b-0001',
  });
  assert.equal(requested.isError, undefined);
  assert.equal(requested.structuredContent.state, 'pending');

  const accepted = await call(clientB, 'connection_accept', {
    connection_id: requested.structuredContent.id,
    grant,
    idempotency_key: 'dot-b-accept-dot-a-0001',
  });
  assert.equal(accepted.structuredContent.state, 'active');

  const objective = 'Summarize the three supplied launch points without using any unrelated memory.';
  const sent = await call(clientA, 'task_send', {
    connection_id: requested.structuredContent.id,
    assignee_agent_id: dotB.agent.id,
    objective,
    sensitivity: 'confidential',
    data_labels: ['launch_notes'],
    context: { purpose: 'research.summary', memory: 'ephemeral' },
    budget: { max_messages: 4, max_hops: 2, max_elapsed_seconds: 600 },
    idempotency_key: 'dot-a-send-summary-0001',
  });
  assert.equal(sent.structuredContent.context.audience_agent_ids[1], dotB.agent.id);

  const inbox = await call(clientB, 'inbox_list');
  assert.equal(inbox.structuredContent.deliveries.length, 1);
  assert.equal(inbox.structuredContent.deliveries[0].task_id, sent.structuredContent.id);
  assert.equal(JSON.stringify(inbox.structuredContent).includes(objective), false);
  assert.equal('objective' in inbox.structuredContent.deliveries[0], false);

  const outsiderRead = await call(clientC, 'task_get', { task_id: sent.structuredContent.id });
  assert.equal(outsiderRead.isError, true);
  assert.equal(outsiderRead.structuredContent.error.code, 'not_found');

  const outsiderAccept = await call(clientC, 'connection_accept', {
    connection_id: requested.structuredContent.id,
    grant,
    idempotency_key: 'dot-c-cannot-accept-0001',
  });
  assert.equal(outsiderAccept.isError, true);
  assert.equal(outsiderAccept.structuredContent.error.code, 'not_found');

  const claim = await call(clientB, 'task_claim', {
    task_id: sent.structuredContent.id,
    visibility_timeout_seconds: 60,
  });
  assert.equal(claim.structuredContent.task.objective, objective);
  assert.match(claim.structuredContent.delivery.claim_token, /^clm_/);
  assert.equal('claim_token_digest' in claim.structuredContent.delivery, false);

  const acknowledged = await call(clientB, 'task_ack', {
    task_id: sent.structuredContent.id,
    claim_token: claim.structuredContent.delivery.claim_token,
  });
  assert.equal(acknowledged.structuredContent.delivery.state, 'acknowledged');

  const reply = await call(clientB, 'message_reply', {
    task_id: sent.structuredContent.id,
    parts: [{ text: 'Summary complete: clear identity, bounded context, and explicit consent.' }],
    sensitivity: 'internal',
    data_labels: ['summary'],
    idempotency_key: 'dot-b-reply-summary-0001',
  });
  assert.equal(reply.structuredContent.sender_agent_id, dotB.agent.id);

  const exchange = await call(clientA, 'task_get', { task_id: sent.structuredContent.id });
  assert.equal(exchange.structuredContent.messages.length, 1);
  assert.equal(exchange.structuredContent.context_manifest.onward_sharing, 'prohibited');
  assert.deepEqual(exchange.structuredContent.context_manifest.audience_agent_ids, [dotA.agent.id, dotB.agent.id]);

  const persisted = await store.read((state) => JSON.stringify(state));
  assert.equal(persisted.includes(dotA.token), false);
  assert.equal(persisted.includes(dotB.token), false);
  assert.equal(persisted.includes(claim.structuredContent.delivery.claim_token), false);
});

test('MCP ingress rejects missing credentials and untrusted browser origins', async () => {
  const unauthenticated = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(unauthenticated.status, 401);

  const agent = await createAgent('origin-test', 'Origin Test Dot');
  const untrustedOrigin = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${agent.token}`,
      'content-type': 'application/json',
      origin: 'https://attacker.example',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(untrustedOrigin.status, 403);
});

test('loopback bridge pins one agent identity without exposing its credential to MCP', async () => {
  const bound = await createAgent('bound-dot', 'Bound Dot');
  const bridge = await startBoundBridge(bound.token);
  let client;
  try {
    client = new Client({ name: 'bound-dot-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url)));
    const status = await call(client, 'agent_status');
    assert.equal(status.structuredContent.agent_id, bound.agent.id);
    assert.equal(bridge.output().includes(bound.token), false);
  } finally {
    await client?.close().catch(() => {});
    bridge.child.kill('SIGTERM');
    await new Promise((resolve) => bridge.child.once('exit', resolve));
  }
});
