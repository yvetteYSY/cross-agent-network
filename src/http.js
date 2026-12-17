import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { agentIdFrom, ownerIdFrom, principalFrom } from './auth.js';
import { AppError, badRequest, notFound } from './errors.js';
import { digest } from './store.js';

function routePattern(pattern) {
  const names = [];
  const source = pattern.split('/').map((part) => {
    if (!part.startsWith(':')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    names.push(part.slice(1));
    return '([^/]+)';
  }).join('/');
  return { regex: new RegExp(`^${source}/?$`), names };
}

function matchRoute(routes, method, pathname) {
  for (const route of routes) {
    if (route.method !== method) continue;
    const match = route.compiled.regex.exec(pathname);
    if (!match) continue;
    return {
      ...route,
      params: Object.fromEntries(route.compiled.names.map((name, index) => [name, decodeURIComponent(match[index + 1])])),
    };
  }
  return null;
}

async function parseBody(request, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new AppError(413, 'body_too_large', 'Request too large', `Request body exceeds ${maxBytes} bytes.`);
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('invalid_json', 'Request body must be valid JSON.');
  }
}

function send(response, status, body, correlationId, headers = {}) {
  const payload = body == null ? '' : `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-correlation-id': correlationId,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(payload);
}

function problem(error, correlationId) {
  const known = error instanceof AppError
    ? error
    : new AppError(500, 'internal_error', 'Internal error', 'An unexpected error occurred.', { retryable: true });
  return {
    status: known.status,
    body: {
      type: `urn:cross-agent-network:problem:${known.code}`,
      title: known.title,
      status: known.status,
      detail: known.detail,
      retryable: known.retryable,
      correlation_id: correlationId,
    },
  };
}

function discoveryCard(origin) {
  return {
    name: 'Cross-Agent Network',
    description: 'Privacy-first C2C, C2B, and B2B task relay for independently operated agents.',
    supportedInterfaces: [{
      url: `${origin}/v1`,
      protocolBinding: 'urn:cross-agent-network:binding:rest:v1',
      protocolVersion: '0.2',
    }],
    capabilities: { streaming: true, pushNotifications: true, extendedAgentCard: false },
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json', 'text/plain'],
    skills: [{
      id: 'relay-task',
      name: 'Relay a bounded task',
      description: 'Routes a consented task between independently operated agents.',
      tags: ['relay', 'tasks', 'approvals'],
    }],
  };
}

export function createHttpServer({
  service,
  store,
  mcpHandler = null,
  oauthService = null,
  maxBodyBytes = 1_048_576,
  allowDevelopmentCredentials = null,
}) {
  const routes = [];
  const add = (method, pattern, handler, options = {}) => {
    routes.push({ method, pattern, handler, options, compiled: routePattern(pattern) });
  };

  add('GET', '/health', async () => {
    if (typeof store.health === 'function') await store.health();
    return { status: 200, body: { status: 'ok', version: '0.4.0' } };
  }, { public: true });
  add('GET', '/.well-known/agent-card.json', async ({ origin }) => ({ status: 200, body: discoveryCard(origin) }), { public: true });
  add('POST', '/v1/agents', async ({ principal, body }) => ({
    status: 201, body: await service.createAgent(ownerIdFrom(principal), body),
  }));
  add('GET', '/v1/agents/:agent_id', async ({ principal, params }) => ({
    status: 200, body: await service.getAgent(ownerIdFrom(principal), params.agent_id),
  }));
  add('POST', '/v1/agents/:agent_id/credential', async ({ principal, params }) => ({
    status: 201, body: await service.rotateAgentCredential(ownerIdFrom(principal), params.agent_id),
  }), { idempotency: false });

  add('GET', '/v1/connections', async ({ principal }) => ({
    status: 200, body: { data: await service.listConnections(ownerIdFrom(principal)), next_cursor: null },
  }));
  add('POST', '/v1/connections', async ({ principal, body }) => ({
    status: 201, body: await service.createConnection(ownerIdFrom(principal), body),
  }));
  add('POST', '/v1/connections/:connection_id/accept', async ({ principal, params, body }) => ({
    status: 200, body: await service.acceptConnection(ownerIdFrom(principal), params.connection_id, body),
  }));
  add('POST', '/v1/connections/:connection_id/revoke', async ({ principal, params }) => ({
    status: 200, body: await service.revokeConnection(ownerIdFrom(principal), params.connection_id),
  }));

  add('GET', '/v1/tasks', async ({ principal, url }) => ({
    status: 200,
    body: {
      data: await service.listTasks(agentIdFrom(principal), {
        connection_id: url.searchParams.get('connection_id'),
        state: url.searchParams.get('state'),
      }),
      next_cursor: null,
    },
  }));
  add('POST', '/v1/tasks', async ({ principal, body }) => ({
    status: 202, body: await service.createTask(agentIdFrom(principal), body),
  }));
  add('GET', '/v1/tasks/:task_id', async ({ principal, params }) => ({
    status: 200, body: await service.getTask(agentIdFrom(principal), params.task_id),
  }));
  add('PATCH', '/v1/tasks/:task_id', async ({ principal, params, body }) => ({
    status: 200, body: await service.updateTaskState(agentIdFrom(principal), params.task_id, body.state),
  }));
  add('DELETE', '/v1/tasks/:task_id', async ({ principal, params }) => {
    await service.deleteTask(agentIdFrom(principal), params.task_id);
    return { status: 204, body: null };
  });
  add('GET', '/v1/tasks/:task_id/messages', async ({ principal, params, url }) => ({
    status: 200,
    body: { data: await service.listMessages(agentIdFrom(principal), params.task_id, Number(url.searchParams.get('after_sequence') ?? 0)) },
  }));
  add('POST', '/v1/tasks/:task_id/messages', async ({ principal, params, body }) => ({
    status: 202, body: await service.createMessage(agentIdFrom(principal), params.task_id, body),
  }));
  add('GET', '/v1/tasks/:task_id/context', async ({ principal, params }) => ({
    status: 200, body: await service.getContextManifest(agentIdFrom(principal), params.task_id),
  }));
  add('POST', '/v1/tasks/:task_id/approvals', async ({ principal, params, body }) => ({
    status: 201, body: await service.createApproval(agentIdFrom(principal), params.task_id, body),
  }));
  add('POST', '/v1/approvals/:approval_id/decision', async ({ principal, params, body }) => ({
    status: 200, body: await service.decideApproval(ownerIdFrom(principal), params.approval_id, body),
  }));
  add('GET', '/v1/tasks/:task_id/events', async ({ principal, params, url, response, correlationId }) => {
    const events = await service.listEvents(agentIdFrom(principal), params.task_id);
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-correlation-id': correlationId,
    });
    const writeEvent = (event) => {
      response.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of events) writeEvent(event);
    if (url.searchParams.get('follow') !== 'true') {
      response.end();
    } else {
      const unsubscribe = store.subscribe(params.task_id, writeEvent);
      response.on('close', unsubscribe);
    }
    return null;
  }, { stream: true });

  add('GET', '/v1/inbox/events', async ({ principal, url, response, correlationId }) => {
    const agentId = agentIdFrom(principal);
    const afterSequence = Number(url.searchParams.get('after_sequence') ?? 0);
    const events = await service.listInboxEvents(agentId, afterSequence);
    response.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-correlation-id': correlationId,
    });
    const writeEvent = (event) => {
      response.write(`id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of events) writeEvent(event);
    if (url.searchParams.get('follow') !== 'true') {
      response.end();
    } else {
      const unsubscribe = store.subscribeInbox(agentId, writeEvent);
      response.on('close', unsubscribe);
    }
    return null;
  }, { stream: true });

  return createServer(async (request, response) => {
    const correlationId = request.headers['x-correlation-id'] || randomUUID();
    let activeIdempotency = null;
    try {
      const origin = oauthService?.publicBaseUrl?.origin ?? `http://${request.headers.host ?? '127.0.0.1'}`;
      const url = new URL(request.url, origin);
      if (oauthService && await oauthService.handle(request, response, url)) return;
      if (url.pathname === '/mcp' && mcpHandler) {
        await mcpHandler(request, response);
        return;
      }
      const route = matchRoute(routes, request.method, url.pathname);
      if (!route) throw notFound('Route');
      const principal = route.options.public ? null : await principalFrom(request, store, {
        expectedResource: oauthService?.resource,
        allowDevelopmentCredentials: allowDevelopmentCredentials ?? process.env.NODE_ENV !== 'production',
      });
      const mutation = ['POST', 'PATCH', 'DELETE'].includes(request.method);
      const body = ['POST', 'PATCH', 'PUT'].includes(request.method) ? await parseBody(request, maxBodyBytes) : {};
      let idempotency = null;

      if (mutation && route.options.idempotency !== false) {
        const key = request.headers['idempotency-key'];
        if (typeof key !== 'string' || key.length < 16 || key.length > 128) {
          throw badRequest('invalid_idempotency_key', 'Idempotency-Key must contain between 16 and 128 characters.');
        }
        const principalId = principal.type === 'owner' ? principal.ownerId : principal.agentId;
        const recordKey = `${principal.type}:${principalId}:${request.method}:${url.pathname}:${key}`;
        const requestDigest = digest(body);
        const reservation = await store.mutate((state) => {
          const previous = state.idempotency[recordKey];
          if (previous) return { previous };
          state.idempotency[recordKey] = {
            request_digest: requestDigest,
            in_progress: true,
            created_at: new Date().toISOString(),
          };
          return { reserved: true };
        });
        if (reservation.previous) {
          const previous = reservation.previous;
          if (previous.request_digest !== requestDigest) {
            throw new AppError(409, 'idempotency_conflict', 'Conflict', 'Idempotency-Key was already used with a different request.');
          }
          if (previous.in_progress) {
            throw new AppError(409, 'idempotency_in_progress', 'Conflict', 'The original request is still in progress.', { retryable: true });
          }
          send(response, previous.status, previous.body, correlationId, { 'idempotency-replayed': 'true' });
          return;
        }
        idempotency = { recordKey, requestDigest, reserved: true };
        activeIdempotency = idempotency;
      }

      const result = await route.handler({
        request, response, principal, body, params: route.params, url, origin, correlationId,
      });
      if (result == null) return;
      if (idempotency) {
        await store.mutate((state) => {
          state.idempotency[idempotency.recordKey] = {
            request_digest: idempotency.requestDigest,
            status: result.status,
            body: result.body,
            created_at: new Date().toISOString(),
          };
        });
        activeIdempotency = null;
      }
      send(response, result.status, result.body, correlationId);
    } catch (error) {
      if (activeIdempotency?.reserved) {
        try {
          await store.mutate((state) => {
            const current = state.idempotency[activeIdempotency.recordKey];
            if (current?.in_progress && current.request_digest === activeIdempotency.requestDigest) {
              delete state.idempotency[activeIdempotency.recordKey];
            }
          });
        } catch {
          // Preserve the original error; stale reservations require operational cleanup.
        }
      }
      const result = problem(error, correlationId);
      const headers = result.status === 401 ? {
        'www-authenticate': oauthService?.challenge('invalid_token', 'Sign in to connect this agent.')
          ?? 'Bearer realm="cross-agent-network"',
      } : {};
      send(response, result.status, result.body, correlationId, headers);
    }
  });
}
