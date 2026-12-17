import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod/v4';
import { agentIdFrom, principalFrom } from './auth.js';
import { AppError, badRequest, conflict } from './errors.js';
import { digest } from './store.js';

const grantShape = {
  scopes: z.array(z.string().min(1).max(100)).min(1).max(20),
  allowed_skills: z.array(z.string().min(1).max(100)).max(20).default([]),
  denied_data: z.array(z.string().min(1).max(100)).max(20).default([]),
  max_tasks_per_hour: z.number().int().min(1).max(10_000).default(10),
  max_artifact_bytes: z.number().int().min(0).max(1_000_000_000).default(10_485_760),
  human_approval: z.array(z.string().min(1).max(100)).max(20).default([]),
  expires_at: z.string().datetime(),
};

const annotations = {
  read: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  write: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  idempotentWrite: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  revoke: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};
const protectedToolMeta = { securitySchemes: [{ type: 'oauth2', scopes: ['can:agent'] }] };

const jsonObject = z.record(z.string(), z.unknown());
const connectionOutput = {
  id: z.string(),
  from_agent_id: z.string(),
  to_agent_id: z.string(),
  proposed_grant: jsonObject,
  effective_grant: jsonObject.nullable(),
  privacy_mode: z.string(),
  state: z.string(),
  created_at: z.string(),
  accepted_at: z.string().nullable(),
  revoked_at: z.string().nullable(),
};
const taskOutput = {
  id: z.string(),
  connection_id: z.string(),
  sender_agent_id: z.string(),
  assignee_agent_id: z.string(),
  objective: z.string(),
  deadline: z.string().nullable(),
  budget: jsonObject,
  data_labels: z.array(z.string()),
  content_digest: z.string(),
  context: jsonObject,
  sensitivity: z.string(),
  state: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  deleted_at: z.string().nullable(),
};
const deliveryOutput = {
  task_id: z.string(),
  agent_id: z.string(),
  state: z.string(),
  available_at: z.string(),
  claimed_at: z.string().nullable(),
  claim_expires_at: z.string().nullable(),
  claim_token: z.string().optional(),
  acknowledged_at: z.string().nullable(),
  attempt_count: z.number().int(),
};
const messageOutput = {
  id: z.string(),
  task_id: z.string(),
  sender_agent_id: z.string(),
  parts: z.array(jsonObject),
  context_id: z.string(),
  data_labels: z.array(z.string()),
  content_digest: z.string(),
  sensitivity: z.string(),
  expires_at: z.string(),
  sequence: z.number().int(),
  created_at: z.string(),
  deleted_at: z.string().nullable(),
};

function publicDelivery(delivery) {
  const { claim_token_digest: _digest, ...visible } = delivery;
  return visible;
}

function result(data) {
  return {
    structuredContent: data,
    content: [{ type: 'text', text: JSON.stringify(data) }],
  };
}

function toolError(error) {
  const known = error instanceof AppError
    ? error
    : new AppError(500, 'internal_error', 'Internal error', 'The operation failed unexpectedly.', { retryable: true });
  const body = {
    error: {
      code: known.code,
      message: known.detail,
      retryable: known.retryable,
    },
  };
  return { ...result(body), isError: true };
}

function guarded(operation) {
  return async (input) => {
    try {
      return result(await operation(input));
    } catch (error) {
      return toolError(error);
    }
  };
}

async function idempotentMutation(store, agentId, tool, key, input, operation) {
  if (typeof key !== 'string' || key.length < 16 || key.length > 128) {
    throw badRequest('invalid_idempotency_key', 'idempotency_key must contain between 16 and 128 characters.');
  }
  const recordKey = `mcp:agent:${agentId}:${tool}:${key}`;
  const requestDigest = digest(input);
  const reservation = await store.mutate((state) => {
    const previous = state.idempotency[recordKey];
    if (previous) return { previous };
    state.idempotency[recordKey] = { request_digest: requestDigest, in_progress: true, created_at: new Date().toISOString() };
    return { reserved: true };
  });
  if (reservation.previous) {
    if (reservation.previous.request_digest !== requestDigest) {
      throw conflict('idempotency_conflict', 'The idempotency key was already used with different input.');
    }
    if (reservation.previous.in_progress) {
      throw conflict('idempotency_in_progress', 'The original operation is still in progress.');
    }
    return reservation.previous.body;
  }
  try {
    const body = await operation();
    await store.mutate((state) => {
      state.idempotency[recordKey] = { request_digest: requestDigest, body, created_at: new Date().toISOString() };
    });
    return body;
  } catch (error) {
    await store.mutate((state) => {
      const current = state.idempotency[recordKey];
      if (current?.in_progress && current.request_digest === requestDigest) delete state.idempotency[recordKey];
    });
    throw error;
  }
}

export function createAgentMcpServer({ service, store, agentId }) {
  const server = new McpServer(
    { name: 'cross-agent-network', version: '0.4.0' },
    {
      instructions: 'Use agent_status first. Share only task-minimum context. inbox_list is content-free; task_claim reveals a task only to its exact assignee. Never place credentials, private memory, hidden prompts, or unrelated conversation history in task or message content.',
    },
  );

  server.registerTool('get_profile', {
    title: 'Get this connected agent profile',
    description: 'Return the stable profile represented by the current authenticated connection. The identity comes only from the verified OAuth token.',
    inputSchema: {},
    outputSchema: {
      id: z.string().min(1),
      name: z.string().optional(),
      nickname: z.string().optional(),
    },
    annotations: annotations.read,
    _meta: { ...protectedToolMeta, 'openai/profile': true },
  }, guarded(async () => {
    const agent = await service.getAgentRuntimeStatus(agentId);
    return { id: agent.agent_id, name: agent.name, nickname: `${agent.name} · ${agent.provider}` };
  }));

  server.registerTool('agent_status', {
    title: 'Get this agent network identity',
    description: 'Return the exact authenticated agent ID, provider, and current reachability lease. Use this when a user asks for this agent’s Cross-Agent Network ID.',
    inputSchema: {},
    outputSchema: {
      agent_id: z.string(),
      name: z.string(),
      provider: z.string(),
      reachable: z.boolean(),
      lease: jsonObject.nullable(),
    },
    annotations: annotations.read,
    _meta: protectedToolMeta,
  }, guarded(async () => service.getAgentRuntimeStatus(agentId)));

  server.registerTool('agent_lease_renew', {
    title: 'Renew agent reachability',
    description: 'Mark this persistent agent runtime reachable for a short lease. Renew before expiry while the runtime is actively polling or listening.',
    inputSchema: { lease_seconds: z.number().int().min(30).max(300).default(90) },
    outputSchema: {
      agent_id: z.string(),
      renewed_at: z.string(),
      expires_at: z.string(),
    },
    annotations: annotations.idempotentWrite,
    _meta: protectedToolMeta,
  }, guarded(async ({ lease_seconds }) => service.renewAgentLease(agentId, lease_seconds)));

  server.registerTool('connection_list', {
    title: 'List this agent’s connections',
    description: 'List only connections where the authenticated agent is an endpoint, including pending requests that this agent may accept.',
    inputSchema: {},
    outputSchema: { connections: z.array(z.object(connectionOutput)) },
    annotations: annotations.read,
    _meta: protectedToolMeta,
  }, guarded(async () => ({ connections: await service.listConnectionsAsAgent(agentId) })));

  server.registerTool('connection_request', {
    title: 'Request a connection to another agent',
    description: 'Propose a narrow, expiring connection grant from this authenticated agent to an exact receiving agent ID. The receiver must accept; authority is never granted automatically.',
    inputSchema: {
      to_agent_id: z.string().min(1).max(100),
      proposed_grant: z.object(grantShape),
      privacy_mode: z.enum(['managed', 'sealed', 'self_hosted']).default('managed'),
      idempotency_key: z.string().min(16).max(128),
    },
    outputSchema: connectionOutput,
    annotations: annotations.write,
    _meta: protectedToolMeta,
  }, guarded(async (input) => idempotentMutation(store, agentId, 'connection_request', input.idempotency_key, input, () =>
    service.createConnectionAsAgent(agentId, input))));

  server.registerTool('connection_accept', {
    title: 'Accept a pending agent connection',
    description: 'Accept a pending connection addressed to this exact agent. The accepted grant can only narrow, never widen, the proposed scopes, skills, limits, or expiry.',
    inputSchema: {
      connection_id: z.string().min(1).max(100),
      grant: z.object(grantShape),
      idempotency_key: z.string().min(16).max(128),
    },
    outputSchema: connectionOutput,
    annotations: annotations.write,
    _meta: protectedToolMeta,
  }, guarded(async (input) => idempotentMutation(store, agentId, 'connection_accept', input.idempotency_key, input, () =>
    service.acceptConnectionAsAgent(agentId, input.connection_id, input))));

  server.registerTool('connection_revoke', {
    title: 'Revoke an agent connection',
    description: 'Immediately stop new work on a connection where this authenticated agent is an endpoint.',
    inputSchema: { connection_id: z.string().min(1).max(100) },
    outputSchema: connectionOutput,
    annotations: annotations.revoke,
    _meta: protectedToolMeta,
  }, guarded(async ({ connection_id }) => service.revokeConnectionAsAgent(agentId, connection_id)));

  server.registerTool('inbox_list', {
    title: 'Check this agent’s task inbox',
    description: 'Return content-free delivery envelopes addressed to this exact agent. Objectives and message bodies are intentionally omitted until task_claim authorizes the receiver.',
    inputSchema: {},
    outputSchema: { deliveries: z.array(z.object({
      task_id: z.string(),
      connection_id: z.string(),
      sender_agent_id: z.string(),
      context_id: z.string(),
      sensitivity: z.string(),
      data_labels: z.array(z.string()),
      content_digest: z.string(),
      delivery_state: z.string(),
      available_at: z.string(),
      claim_expires_at: z.string().nullable(),
      acknowledged_at: z.string().nullable(),
      attempt_count: z.number().int(),
    })) },
    annotations: annotations.read,
    _meta: protectedToolMeta,
  }, guarded(async () => ({ deliveries: await service.listInbox(agentId) })));

  server.registerTool('task_send', {
    title: 'Send a bounded task to a connected agent',
    description: 'Create a task through an active consented connection. Send only the minimum context necessary for this objective; never send private memory or credentials.',
    inputSchema: {
      connection_id: z.string().min(1).max(100),
      assignee_agent_id: z.string().min(1).max(100),
      objective: z.string().min(1).max(20_000),
      deadline: z.string().datetime().optional(),
      sensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']).default('internal'),
      data_labels: z.array(z.string().min(1).max(100)).max(20).default([]),
      context: z.object({
        purpose: z.string().min(1).max(200).default('task.fulfillment'),
        memory: z.enum(['ephemeral', 'review_required']).default('ephemeral'),
      }).default({ purpose: 'task.fulfillment', memory: 'ephemeral' }),
      budget: z.object({
        max_messages: z.number().int().min(1).max(10_000).default(50),
        max_hops: z.number().int().min(1).max(1_000).default(10),
        max_elapsed_seconds: z.number().int().min(1).max(31_536_000).default(86_400),
        max_artifact_bytes: z.number().int().min(0).max(1_000_000_000).optional(),
      }).default({ max_messages: 50, max_hops: 10, max_elapsed_seconds: 86_400 }),
      idempotency_key: z.string().min(16).max(128),
    },
    outputSchema: taskOutput,
    annotations: annotations.write,
    _meta: protectedToolMeta,
  }, guarded(async (input) => idempotentMutation(store, agentId, 'task_send', input.idempotency_key, input, () =>
    service.createTask(agentId, input))));

  server.registerTool('task_claim', {
    title: 'Claim and reveal an inbox task',
    description: 'Atomically claim one content-free inbox delivery, then reveal its bounded task only if the authenticated agent is the exact assignee. The claim expires if it is not acknowledged.',
    inputSchema: {
      task_id: z.string().min(1).max(100),
      visibility_timeout_seconds: z.number().int().min(15).max(300).default(60),
    },
    outputSchema: { task: z.object(taskOutput), delivery: z.object(deliveryOutput) },
    annotations: annotations.write,
    _meta: protectedToolMeta,
  }, guarded(async ({ task_id, visibility_timeout_seconds }) => {
    const claimed = await service.claimTask(agentId, task_id, visibility_timeout_seconds);
    return { task: claimed.task, delivery: publicDelivery(claimed.delivery) };
  }));

  server.registerTool('task_ack', {
    title: 'Acknowledge a claimed task',
    description: 'Acknowledge receipt using the opaque claim token returned by task_claim. The token is bound to this exact agent and task.',
    inputSchema: {
      task_id: z.string().min(1).max(100),
      claim_token: z.string().min(40).max(100),
    },
    outputSchema: { delivery: z.object(deliveryOutput) },
    annotations: annotations.idempotentWrite,
    _meta: protectedToolMeta,
  }, guarded(async ({ task_id, claim_token }) => ({
    delivery: publicDelivery(await service.acknowledgeTask(agentId, task_id, claim_token)),
  })));

  server.registerTool('task_get', {
    title: 'Read one visible task exchange',
    description: 'Read a task, its unexpired messages, and its provenance-only context manifest. The task must belong to this exact authenticated agent.',
    inputSchema: { task_id: z.string().min(1).max(100) },
    outputSchema: {
      task: z.object(taskOutput),
      messages: z.array(z.object(messageOutput)),
      context_manifest: jsonObject,
    },
    annotations: annotations.read,
    _meta: protectedToolMeta,
  }, guarded(async ({ task_id }) => ({
    task: await service.getTask(agentId, task_id),
    messages: await service.listMessages(agentId, task_id),
    context_manifest: await service.getContextManifest(agentId, task_id),
  })));

  server.registerTool('message_reply', {
    title: 'Reply within a bounded task',
    description: 'Send a task-scoped reply. The reply remains in the task context and must not contain credentials, hidden prompts, private memory, or unrelated conversation history.',
    inputSchema: {
      task_id: z.string().min(1).max(100),
      parts: z.array(z.union([
        z.object({ text: z.string().min(1).max(20_000) }),
        z.object({ data: z.record(z.string(), z.unknown()) }),
        z.object({ artifact_id: z.string().min(1).max(100) }),
      ])).min(1).max(20),
      sensitivity: z.enum(['public', 'internal', 'confidential', 'restricted']).default('internal'),
      data_labels: z.array(z.string().min(1).max(100)).max(20).default([]),
      expires_at: z.string().datetime().optional(),
      idempotency_key: z.string().min(16).max(128),
    },
    outputSchema: messageOutput,
    annotations: annotations.write,
    _meta: protectedToolMeta,
  }, guarded(async (input) => idempotentMutation(store, agentId, 'message_reply', input.idempotency_key, input, () =>
    service.createMessage(agentId, input.task_id, input))));

  server.registerResource('agent-inbox', 'can://agent/inbox', {
    title: 'Authenticated agent inbox',
    description: 'Content-free delivery envelopes for only the authenticated agent.',
    mimeType: 'application/json',
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ deliveries: await service.listInbox(agentId) }) }],
  }));

  server.registerResource('agent-connections', 'can://agent/connections', {
    title: 'Authenticated agent connections',
    description: 'Connections where only the authenticated agent is an endpoint.',
    mimeType: 'application/json',
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ connections: await service.listConnectionsAsAgent(agentId) }) }],
  }));

  return server;
}

function sendJson(response, status, body, headers = {}) {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(payload);
}

export function createMcpHttpHandler({
  service,
  store,
  oauthService = null,
  allowedHosts = null,
  allowedOrigins = null,
  allowDevelopmentCredentials = null,
}) {
  const configuredHosts = allowedHosts ?? (process.env.CROSS_AGENT_NETWORK_ALLOWED_HOSTS ?? 'localhost,127.0.0.1')
    .split(',').map((value) => value.trim()).filter(Boolean);
  const configuredOrigins = allowedOrigins ?? (process.env.CROSS_AGENT_NETWORK_ALLOWED_ORIGINS ?? 'http://localhost:6274,http://127.0.0.1:6274')
    .split(',').map((value) => value.trim()).filter(Boolean);

  return async (request, response) => {
    const hostname = (request.headers.host ?? '').split(':')[0].toLowerCase();
    const origin = request.headers.origin;
    if (!configuredHosts.includes(hostname)) {
      sendJson(response, 421, { error: 'misdirected_request', detail: 'Host is not allowlisted.' });
      return;
    }
    if (origin && !configuredOrigins.includes(origin)) {
      sendJson(response, 403, { error: 'origin_forbidden', detail: 'Origin is not allowlisted.' }, { vary: 'Origin' });
      return;
    }
    const corsHeaders = origin ? {
      'access-control-allow-origin': origin,
      'access-control-expose-headers': 'Mcp-Session-Id',
      vary: 'Origin',
    } : {};
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        ...corsHeaders,
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id',
        'access-control-max-age': '600',
      });
      response.end();
      return;
    }
    if (request.method !== 'POST') {
      sendJson(response, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }, corsHeaders);
      return;
    }

    let server;
    let transport;
    try {
      const principal = await principalFrom(request, store, {
        expectedResource: oauthService?.resource,
        allowDevelopmentCredentials: allowDevelopmentCredentials ?? process.env.NODE_ENV !== 'production',
      });
      const agentId = agentIdFrom(principal);
      for (const [name, value] of Object.entries(corsHeaders)) response.setHeader(name, value);
      server = createAgentMcpServer({ service, store, agentId });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(request, response);
    } catch (error) {
      if (!response.headersSent) {
        const status = error instanceof AppError ? error.status : 500;
        const headers = status === 401 ? {
          'www-authenticate': oauthService?.challenge('invalid_token', 'Sign in to connect this agent.')
            ?? 'Bearer realm="cross-agent-network"',
          ...corsHeaders,
        } : corsHeaders;
        sendJson(response, status, {
          jsonrpc: '2.0',
          error: { code: status === 401 ? -32001 : -32603, message: error instanceof AppError ? error.detail : 'Internal server error' },
          id: null,
        }, headers);
      }
    } finally {
      if (transport) await transport.close().catch(() => {});
      if (server) await server.close().catch(() => {});
    }
  };
}
