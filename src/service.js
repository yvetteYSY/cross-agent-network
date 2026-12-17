import { randomBytes, randomUUID } from 'node:crypto';
import { badRequest, conflict, forbidden, notFound } from './errors.js';
import { digest } from './store.js';

const PROVIDER_ID = /^[a-z][a-z0-9._-]{0,63}$/;
const PRIVACY_MODES = new Set(['managed', 'sealed', 'self_hosted']);
const SENSITIVITY = new Set(['public', 'internal', 'confidential', 'restricted']);
const TERMINAL_TASK_STATES = new Set(['completed', 'failed', 'canceled', 'expired']);
const TASK_TRANSITIONS = {
  submitted: new Set(['working', 'input_required', 'approval_required', 'completed', 'failed', 'canceled', 'expired']),
  working: new Set(['input_required', 'approval_required', 'completed', 'failed', 'canceled', 'expired']),
  input_required: new Set(['working', 'canceled', 'expired']),
  approval_required: new Set(['working', 'failed', 'canceled', 'expired']),
};
const MEMORY_POLICIES = new Set(['ephemeral', 'review_required']);
const CREDENTIAL_PATTERNS = [
  /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i,
  /\bbearer\s+[a-z0-9._~+/=-]{16,}/i,
  /\b(?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\b\s*[:=]\s*["']?[a-z0-9._~+/=-]{8,}/i,
];

const now = () => new Date().toISOString();
const id = (prefix) => `${prefix}_${randomUUID().replaceAll('-', '')}`;

function assertString(value, field, { max = 10_000, min = 1 } = {}) {
  if (typeof value !== 'string' || value.length < min || value.length > max) {
    throw badRequest('invalid_field', `${field} must be a string between ${min} and ${max} characters.`);
  }
  return value;
}

function assertDate(value, field, { future = false } = {}) {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw badRequest('invalid_field', `${field} must be an ISO 8601 timestamp.`);
  }
  if (future && Date.parse(value) <= Date.now()) {
    throw badRequest('invalid_field', `${field} must be in the future.`);
  }
  return value;
}

function assertOwnerAgent(state, ownerId, agentId) {
  const agent = state.agents[agentId];
  if (!agent || agent.owner_id !== ownerId) throw notFound('Agent');
  return agent;
}

function assertAgent(state, agentId) {
  const agent = state.agents[agentId];
  if (!agent) throw notFound('Agent');
  return agent;
}

function assertAgentTask(state, agentId, taskId) {
  const task = state.tasks[taskId];
  if (!task) throw notFound('Task');
  if (![task.sender_agent_id, task.assignee_agent_id].includes(agentId)) throw notFound('Task');
  return task;
}

function stringList(value, field, { maxItems = 20, maxLength = 100 } = {}) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > maxItems) {
    throw badRequest('invalid_field', `${field} must be an array with at most ${maxItems} items.`);
  }
  return [...new Set(value.map((item) => assertString(item, field, { max: maxLength })))];
}

function assertDataAllowed(connection, dataLabels) {
  const denied = new Set(connection.effective_grant.denied_data);
  const blocked = dataLabels.filter((label) => denied.has(label));
  if (blocked.length > 0) {
    throw forbidden(`The connection prohibits these data labels: ${blocked.join(', ')}.`);
  }
}

function assertNoCredentials(value) {
  const serialized = JSON.stringify(value);
  if (CREDENTIAL_PATTERNS.some((pattern) => pattern.test(serialized))) {
    throw badRequest('credential_in_content', 'Credentials and bearer tokens must not be sent in task or message content.');
  }
}

function validateGrant(grant) {
  if (!grant || typeof grant !== 'object' || !Array.isArray(grant.scopes) || grant.scopes.length === 0) {
    throw badRequest('invalid_grant', 'grant.scopes must be a non-empty array.');
  }
  return {
    scopes: [...new Set(grant.scopes.map((scope) => assertString(scope, 'grant.scope', { max: 100 })))],
    allowed_skills: stringList(grant.allowed_skills, 'grant.allowed_skills'),
    denied_data: stringList(grant.denied_data, 'grant.denied_data'),
    max_tasks_per_hour: Number.isInteger(grant.max_tasks_per_hour) && grant.max_tasks_per_hour > 0 ? grant.max_tasks_per_hour : 10,
    max_artifact_bytes: Number.isInteger(grant.max_artifact_bytes) && grant.max_artifact_bytes >= 0 ? grant.max_artifact_bytes : 10_485_760,
    human_approval: stringList(grant.human_approval, 'grant.human_approval'),
    expires_at: assertDate(grant.expires_at, 'grant.expires_at', { future: true }),
  };
}

function boundedPositiveInteger(value, fallback, field, maximum = 1_000_000) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw badRequest('invalid_budget', `${field} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

function boundedNonNegativeInteger(value, fallback, field, maximum = 1_000_000_000) {
  if (value == null) return fallback;
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw badRequest('invalid_budget', `${field} must be an integer between 0 and ${maximum}.`);
  }
  return value;
}

function assertConnectionActive(connection) {
  if (connection.state !== 'active') throw conflict('connection_not_active', 'The connection is not active.');
  if (Date.parse(connection.effective_grant.expires_at) <= Date.now()) {
    throw conflict('connection_expired', 'The connection grant has expired.');
  }
}

function assertScope(connection, scope) {
  assertConnectionActive(connection);
  if (!connection.effective_grant.scopes.includes(scope)) {
    throw forbidden(`The connection grant does not include ${scope}.`);
  }
}

function connectionAllows(connection, scope) {
  return connection?.state === 'active'
    && Date.parse(connection.effective_grant?.expires_at) > Date.now()
    && connection.effective_grant.scopes.includes(scope);
}

function createConnectionRecord(state, fromAgentId, input) {
  const grant = validateGrant(input.proposed_grant);
  if (!PRIVACY_MODES.has(input.privacy_mode)) throw badRequest('invalid_privacy_mode', 'privacy_mode is not supported.');
  const from = assertAgent(state, fromAgentId);
  const to = state.agents[input.to_agent_id];
  if (!to) throw notFound('Receiving agent');
  if (from.id === to.id) throw badRequest('invalid_connection', 'An agent cannot connect to itself.');
  const duplicate = Object.values(state.connections).find((connection) =>
    connection.from_agent_id === from.id && connection.to_agent_id === to.id && ['pending', 'active'].includes(connection.state));
  if (duplicate) throw conflict('connection_exists', 'A pending or active connection already exists for these agents.');
  const connection = {
    id: id('con'), from_agent_id: from.id, to_agent_id: to.id,
    proposed_grant: grant, effective_grant: null, privacy_mode: input.privacy_mode,
    state: 'pending', created_at: now(), accepted_at: null, revoked_at: null,
  };
  state.connections[connection.id] = connection;
  return connection;
}

function acceptConnectionRecord(state, receivingAgentId, connectionId, input) {
  const acceptedGrant = validateGrant(input.grant);
  const connection = state.connections[connectionId];
  if (!connection || connection.to_agent_id !== receivingAgentId) throw notFound('Connection');
  if (connection.state !== 'pending') throw conflict('invalid_connection_state', 'Only pending connections can be accepted.');
  const proposed = new Set(connection.proposed_grant.scopes);
  if (acceptedGrant.scopes.some((scope) => !proposed.has(scope))) {
    throw badRequest('grant_escalation', 'The accepted grant cannot add scopes that were not proposed.');
  }
  const proposedSkills = new Set(connection.proposed_grant.allowed_skills);
  if (acceptedGrant.allowed_skills.some((skill) => !proposedSkills.has(skill))) {
    throw badRequest('grant_escalation', 'The accepted grant cannot add skills that were not proposed.');
  }
  connection.effective_grant = {
    ...acceptedGrant,
    denied_data: [...new Set([...connection.proposed_grant.denied_data, ...acceptedGrant.denied_data])],
    max_tasks_per_hour: Math.min(connection.proposed_grant.max_tasks_per_hour, acceptedGrant.max_tasks_per_hour),
    max_artifact_bytes: Math.min(connection.proposed_grant.max_artifact_bytes, acceptedGrant.max_artifact_bytes),
    human_approval: [...new Set([...connection.proposed_grant.human_approval, ...acceptedGrant.human_approval])],
    expires_at: new Date(Math.min(
      Date.parse(connection.proposed_grant.expires_at),
      Date.parse(acceptedGrant.expires_at),
    )).toISOString(),
  };
  connection.state = 'active';
  connection.accepted_at = now();
  return connection;
}

function revokeConnectionRecord(state, agentId, connectionId) {
  const connection = state.connections[connectionId];
  if (!connection || ![connection.from_agent_id, connection.to_agent_id].includes(agentId)) throw notFound('Connection');
  if (connection.state !== 'revoked') {
    connection.state = 'revoked';
    connection.revoked_at = now();
  }
  return connection;
}

function effectiveDeliveryState(delivery) {
  if (delivery.state === 'claimed' && Date.parse(delivery.claim_expires_at) <= Date.now()) return 'available';
  if (delivery.state === 'queued') return 'available';
  return delivery.state;
}

export class RelayService {
  constructor(store) {
    this.store = store;
  }

  async createAgent(ownerId, input) {
    const name = assertString(input.name, 'name', { max: 100 });
    if (typeof input.provider !== 'string' || !PROVIDER_ID.test(input.provider)) {
      throw badRequest(
        'invalid_provider',
        'provider must be a lowercase identifier of 1–64 letters, digits, dots, underscores, or hyphens.',
      );
    }
    if (input.agent_card_url != null) {
      try { new URL(input.agent_card_url); } catch { throw badRequest('invalid_url', 'agent_card_url must be an absolute URL.'); }
    }
    const agent = {
      id: id('agt'), owner_id: ownerId, name, provider: input.provider,
      agent_card_url: input.agent_card_url ?? null, public_key: input.public_key ?? null, created_at: now(),
    };
    await this.store.mutate((state) => { state.agents[agent.id] = agent; });
    return agent;
  }

  async rotateAgentCredential(ownerId, agentId) {
    const accessToken = `can_${randomBytes(32).toString('base64url')}`;
    const tokenDigest = digest(accessToken);
    const credential = await this.store.mutate((state) => {
      const agent = assertOwnerAgent(state, ownerId, agentId);
      const rotatedAt = now();
      for (const current of Object.values(state.agent_credentials)) {
        if (current.agent_id === agent.id && current.revoked_at == null) current.revoked_at = rotatedAt;
      }
      const created = {
        id: id('cred'), agent_id: agent.id, token_digest: tokenDigest,
        created_at: rotatedAt, revoked_at: null,
      };
      state.agent_credentials[tokenDigest] = created;
      return created;
    });
    return {
      credential_id: credential.id,
      agent_id: credential.agent_id,
      access_token: accessToken,
      token_type: 'Bearer',
      created_at: credential.created_at,
    };
  }

  async getAgent(ownerId, agentId) {
    return this.store.read((state) => {
      const agent = state.agents[agentId];
      if (!agent) throw notFound('Agent');
      if (agent.owner_id === ownerId) return agent;
      const visible = Object.values(state.connections).some((connection) => {
        const paired = connection.from_agent_id === agentId ? connection.to_agent_id
          : connection.to_agent_id === agentId ? connection.from_agent_id : null;
        return paired && state.agents[paired]?.owner_id === ownerId;
      });
      if (!visible) throw notFound('Agent');
      const { owner_id: _ownerId, ...publicAgent } = agent;
      return publicAgent;
    });
  }

  async getAgentRuntimeStatus(agentId) {
    return this.store.read((state) => {
      const agent = assertAgent(state, agentId);
      const lease = state.agent_leases[agentId] ?? null;
      return {
        agent_id: agent.id,
        name: agent.name,
        provider: agent.provider,
        reachable: lease != null && Date.parse(lease.expires_at) > Date.now(),
        lease,
      };
    });
  }

  async renewAgentLease(agentId, leaseSeconds = 90) {
    if (!Number.isInteger(leaseSeconds) || leaseSeconds < 30 || leaseSeconds > 300) {
      throw badRequest('invalid_lease', 'lease_seconds must be an integer between 30 and 300.');
    }
    return this.store.mutate((state) => {
      assertAgent(state, agentId);
      const renewedAt = now();
      const lease = {
        agent_id: agentId,
        renewed_at: renewedAt,
        expires_at: new Date(Date.parse(renewedAt) + leaseSeconds * 1000).toISOString(),
      };
      state.agent_leases[agentId] = lease;
      return lease;
    });
  }

  async createConnection(ownerId, input) {
    return this.store.mutate((state) => {
      const from = assertOwnerAgent(state, ownerId, input.from_agent_id);
      return createConnectionRecord(state, from.id, input);
    });
  }

  async createConnectionAsAgent(agentId, input) {
    return this.store.mutate((state) => createConnectionRecord(state, agentId, input));
  }

  async listConnections(ownerId) {
    return this.store.read((state) => Object.values(state.connections)
      .filter((connection) => state.agents[connection.from_agent_id]?.owner_id === ownerId || state.agents[connection.to_agent_id]?.owner_id === ownerId)
      .sort((a, b) => a.created_at.localeCompare(b.created_at)));
  }

  async listConnectionsAsAgent(agentId) {
    return this.store.read((state) => {
      assertAgent(state, agentId);
      return Object.values(state.connections)
        .filter((connection) => [connection.from_agent_id, connection.to_agent_id].includes(agentId))
        .sort((a, b) => a.created_at.localeCompare(b.created_at));
    });
  }

  async acceptConnection(ownerId, connectionId, input) {
    return this.store.mutate((state) => {
      const connection = state.connections[connectionId];
      if (!connection) throw notFound('Connection');
      assertOwnerAgent(state, ownerId, connection.to_agent_id);
      return acceptConnectionRecord(state, connection.to_agent_id, connectionId, input);
    });
  }

  async acceptConnectionAsAgent(agentId, connectionId, input) {
    return this.store.mutate((state) => acceptConnectionRecord(state, agentId, connectionId, input));
  }

  async revokeConnection(ownerId, connectionId) {
    return this.store.mutate((state) => {
      const connection = state.connections[connectionId];
      if (!connection) throw notFound('Connection');
      const ownsEndpoint = [connection.from_agent_id, connection.to_agent_id]
        .some((agentId) => state.agents[agentId]?.owner_id === ownerId);
      if (!ownsEndpoint) throw notFound('Connection');
      if (connection.state !== 'revoked') {
        connection.state = 'revoked';
        connection.revoked_at = now();
      }
      return connection;
    });
  }

  async revokeConnectionAsAgent(agentId, connectionId) {
    return this.store.mutate((state) => revokeConnectionRecord(state, agentId, connectionId));
  }

  async createTask(agentId, input) {
    const objective = assertString(input.objective, 'objective', { max: 20_000 });
    assertNoCredentials(objective);
    const dataLabels = stringList(input.data_labels, 'data_labels');
    const purpose = assertString(input.context?.purpose ?? 'task.fulfillment', 'context.purpose', { max: 200 });
    const memory = input.context?.memory ?? 'ephemeral';
    if (!MEMORY_POLICIES.has(memory)) throw badRequest('invalid_memory_policy', 'context.memory is not supported.');
    const task = await this.store.mutate((state) => {
      const connection = state.connections[input.connection_id];
      if (!connection) throw notFound('Connection');
      const sender = assertAgent(state, agentId);
      if (sender.id !== connection.from_agent_id) throw notFound('Connection');
      if (input.assignee_agent_id !== connection.to_agent_id) {
        throw badRequest('invalid_assignee', 'assignee_agent_id must be the receiving agent on the connection.');
      }
      assertScope(connection, 'tasks:create');
      assertDataAllowed(connection, dataLabels);
      const hourAgo = Date.now() - 3_600_000;
      const recentCount = Object.values(state.tasks).filter((candidate) =>
        candidate.connection_id === connection.id && Date.parse(candidate.created_at) >= hourAgo).length;
      if (recentCount >= connection.effective_grant.max_tasks_per_hour) {
        throw conflict('task_rate_limit', 'The connection task budget is exhausted for this hour.');
      }
      const createdAt = now();
      const budget = {
        max_messages: boundedPositiveInteger(input.budget?.max_messages, 50, 'budget.max_messages', 10_000),
        max_hops: boundedPositiveInteger(input.budget?.max_hops, 10, 'budget.max_hops', 1_000),
        max_elapsed_seconds: boundedPositiveInteger(input.budget?.max_elapsed_seconds, 86_400, 'budget.max_elapsed_seconds', 31_536_000),
        max_artifact_bytes: Math.min(
          boundedNonNegativeInteger(input.budget?.max_artifact_bytes, connection.effective_grant.max_artifact_bytes, 'budget.max_artifact_bytes'),
          connection.effective_grant.max_artifact_bytes,
        ),
      };
      if (input.deadline != null) assertDate(input.deadline, 'deadline', { future: true });
      const contextExpiresAt = new Date(Math.min(
        Date.parse(connection.effective_grant.expires_at),
        input.deadline == null ? Number.POSITIVE_INFINITY : Date.parse(input.deadline),
        Date.parse(createdAt) + budget.max_elapsed_seconds * 1000,
      )).toISOString();
      const created = {
        id: id('tsk'), connection_id: connection.id, sender_agent_id: sender.id,
        assignee_agent_id: connection.to_agent_id, objective,
        deadline: input.deadline ?? null,
        budget,
        data_labels: dataLabels,
        content_digest: digest({ objective, data_labels: dataLabels }),
        context: {
          id: id('ctx'), isolation: 'task',
          audience_agent_ids: [sender.id, connection.to_agent_id],
          purpose, memory, onward_sharing: 'prohibited', expires_at: contextExpiresAt,
        },
        sensitivity: SENSITIVITY.has(input.sensitivity) ? input.sensitivity : 'internal',
        state: 'submitted', created_at: createdAt, updated_at: createdAt, deleted_at: null,
      };
      state.tasks[created.id] = created;
      state.deliveries[created.id] = {
        task_id: created.id,
        agent_id: created.assignee_agent_id,
        state: 'queued',
        available_at: createdAt,
        claimed_at: null,
        claim_expires_at: null,
        claim_token_digest: null,
        acknowledged_at: null,
        attempt_count: 0,
      };
      return created;
    });
    await this.store.appendEvent(task.id, {
      id: id('evt'), type: 'task.created', actor_id: task.sender_agent_id, occurred_at: now(), data: { state: task.state },
    });
    await this.store.appendInboxEvent(task.assignee_agent_id, {
      id: id('iev'),
      type: 'inbox.task_available',
      occurred_at: now(),
      task_id: task.id,
      connection_id: task.connection_id,
      sender_agent_id: task.sender_agent_id,
    });
    return task;
  }

  async listInbox(agentId) {
    return this.store.read((state) => {
      assertAgent(state, agentId);
      return Object.values(state.tasks)
        .filter((task) => !task.deleted_at && task.assignee_agent_id === agentId)
        .filter((task) => connectionAllows(state.connections[task.connection_id], 'tasks:read'))
        .map((task) => {
          const delivery = state.deliveries[task.id] ?? {
            task_id: task.id,
            agent_id: agentId,
            state: 'queued',
            available_at: task.created_at,
            claimed_at: null,
            claim_expires_at: null,
            acknowledged_at: null,
            attempt_count: 0,
          };
          return {
            task_id: task.id,
            connection_id: task.connection_id,
            sender_agent_id: task.sender_agent_id,
            context_id: task.context.id,
            sensitivity: task.sensitivity,
            data_labels: task.data_labels,
            content_digest: task.content_digest,
            delivery_state: effectiveDeliveryState(delivery),
            available_at: delivery.available_at,
            claim_expires_at: delivery.claim_expires_at,
            acknowledged_at: delivery.acknowledged_at,
            attempt_count: delivery.attempt_count,
          };
        })
        .filter((delivery) => delivery.delivery_state !== 'acknowledged')
        .sort((a, b) => a.available_at.localeCompare(b.available_at));
    });
  }

  async claimTask(agentId, taskId, visibilityTimeoutSeconds = 60) {
    if (!Number.isInteger(visibilityTimeoutSeconds) || visibilityTimeoutSeconds < 15 || visibilityTimeoutSeconds > 300) {
      throw badRequest('invalid_visibility_timeout', 'visibility_timeout_seconds must be an integer between 15 and 300.');
    }
    const claimToken = `clm_${randomBytes(32).toString('base64url')}`;
    const claimed = await this.store.mutate((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.assignee_agent_id !== agentId || task.deleted_at) throw notFound('Task');
      assertScope(state.connections[task.connection_id], 'tasks:read');
      const delivery = state.deliveries[task.id] ?? {
        task_id: task.id,
        agent_id: agentId,
        state: 'queued',
        available_at: task.created_at,
        claimed_at: null,
        claim_expires_at: null,
        claim_token_digest: null,
        acknowledged_at: null,
        attempt_count: 0,
      };
      const stateNow = effectiveDeliveryState(delivery);
      if (stateNow === 'acknowledged') throw conflict('delivery_acknowledged', 'The task delivery was already acknowledged.');
      if (stateNow === 'claimed') throw conflict('delivery_claimed', 'The task delivery is already claimed.', { retryable: true });
      const claimedAt = now();
      Object.assign(delivery, {
        state: 'claimed',
        claimed_at: claimedAt,
        claim_expires_at: new Date(Date.parse(claimedAt) + visibilityTimeoutSeconds * 1000).toISOString(),
        claim_token_digest: digest(claimToken),
        attempt_count: delivery.attempt_count + 1,
      });
      state.deliveries[task.id] = delivery;
      return { task, delivery };
    });
    return { task: claimed.task, delivery: { ...claimed.delivery, claim_token: claimToken, claim_token_digest: undefined } };
  }

  async acknowledgeTask(agentId, taskId, claimToken) {
    assertString(claimToken, 'claim_token', { min: 40, max: 100 });
    return this.store.mutate((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.assignee_agent_id !== agentId) throw notFound('Task');
      const delivery = state.deliveries[taskId];
      if (!delivery || delivery.agent_id !== agentId || delivery.claim_token_digest !== digest(claimToken)) {
        throw notFound('Task delivery');
      }
      if (delivery.state === 'acknowledged') {
        return { ...delivery, claim_token_digest: undefined };
      }
      if (delivery.state !== 'claimed' || Date.parse(delivery.claim_expires_at) <= Date.now()) {
        throw conflict('claim_expired', 'The task claim expired and must be reacquired.');
      }
      delivery.state = 'acknowledged';
      delivery.acknowledged_at = now();
      return { ...delivery, claim_token_digest: undefined };
    });
  }

  async listTasks(agentId, filters = {}) {
    return this.store.read((state) => Object.values(state.tasks)
      .filter((task) => !task.deleted_at)
      .filter((task) => task.sender_agent_id === agentId || task.assignee_agent_id === agentId)
      .filter((task) => connectionAllows(state.connections[task.connection_id], 'tasks:read'))
      .filter((task) => !filters.connection_id || task.connection_id === filters.connection_id)
      .filter((task) => !filters.state || task.state === filters.state)
      .sort((a, b) => a.created_at.localeCompare(b.created_at)));
  }

  async getTask(agentId, taskId) {
    return this.store.read((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.deleted_at) throw notFound('Task');
      assertScope(state.connections[task.connection_id], 'tasks:read');
      return task;
    });
  }

  async updateTaskState(agentId, taskId, nextState) {
    const task = await this.store.mutate((state) => {
      const current = assertAgentTask(state, agentId, taskId);
      if (current.deleted_at) throw notFound('Task');
      const isAssignee = current.assignee_agent_id === agentId;
      const isSender = current.sender_agent_id === agentId;
      if (!isAssignee && !(isSender && nextState === 'canceled')) throw forbidden();
      if (TERMINAL_TASK_STATES.has(current.state) || !TASK_TRANSITIONS[current.state]?.has(nextState)) {
        throw conflict('invalid_task_transition', `Task cannot transition from ${current.state} to ${nextState}.`);
      }
      current.state = nextState;
      current.updated_at = now();
      return current;
    });
    await this.store.appendEvent(task.id, {
      id: id('evt'), type: 'task.state_changed', actor_id: agentId, occurred_at: now(), data: { state: task.state },
    });
    return task;
  }

  async deleteTask(agentId, taskId) {
    const task = await this.store.mutate((state) => {
      const current = assertAgentTask(state, agentId, taskId);
      if (current.sender_agent_id !== agentId) throw notFound('Task');
      current.objective = '[deleted]';
      current.deleted_at = now();
      current.updated_at = current.deleted_at;
      for (const message of Object.values(state.messages)) {
        if (message.task_id === current.id) {
          message.parts = [{ text: '[deleted]' }];
          message.deleted_at = current.deleted_at;
        }
      }
      for (const approval of Object.values(state.approvals)) {
        if (approval.task_id === current.id) approval.action = { deleted: true };
      }
      return current;
    });
    await this.store.appendEvent(task.id, {
      id: id('evt'), type: 'task.deleted', actor_id: agentId, occurred_at: now(), data: {},
    });
  }

  async createMessage(agentId, taskId, input) {
    if (!Array.isArray(input.parts) || input.parts.length === 0 || input.parts.length > 20) {
      throw badRequest('invalid_parts', 'parts must contain between 1 and 20 content parts.');
    }
    if (!SENSITIVITY.has(input.sensitivity)) throw badRequest('invalid_sensitivity', 'sensitivity is not supported.');
    assertNoCredentials(input.parts);
    const dataLabels = stringList(input.data_labels, 'data_labels');
    const message = await this.store.mutate((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.deleted_at || TERMINAL_TASK_STATES.has(task.state)) throw conflict('task_not_writable', 'The task is not writable.');
      if (input.sender_agent_id != null && input.sender_agent_id !== agentId) {
        throw forbidden('sender_agent_id does not match the authenticated agent.');
      }
      const actor = assertAgent(state, agentId);
      const connection = state.connections[task.connection_id];
      assertScope(connection, 'messages:send');
      assertDataAllowed(connection, dataLabels);
      const existing = Object.values(state.messages).filter((candidate) => candidate.task_id === task.id);
      if (existing.length >= task.budget.max_messages) throw conflict('message_budget_exhausted', 'The task message budget is exhausted.');
      for (const part of input.parts) {
        const valid = part && typeof part === 'object' && ['text', 'data', 'artifact_id'].filter((key) => key in part).length === 1;
        if (!valid) throw badRequest('invalid_part', 'Each content part must contain exactly one of text, data, or artifact_id.');
      }
      const messageExpiresAt = input.expires_at == null ? task.context.expires_at : assertDate(input.expires_at, 'expires_at', { future: true });
      if (Date.parse(messageExpiresAt) > Date.parse(task.context.expires_at)) {
        throw badRequest('invalid_expiry', 'Message expiry cannot exceed the task context expiry.');
      }
      const created = {
        id: id('msg'), task_id: task.id, sender_agent_id: actor.id, parts: input.parts,
        context_id: task.context.id, data_labels: dataLabels,
        content_digest: digest({ parts: input.parts, data_labels: dataLabels }),
        sensitivity: input.sensitivity, expires_at: messageExpiresAt,
        sequence: existing.length + 1, created_at: now(), deleted_at: null,
      };
      state.messages[created.id] = created;
      task.updated_at = created.created_at;
      return created;
    });
    await this.store.appendEvent(taskId, {
      id: id('evt'), type: 'message.created', actor_id: message.sender_agent_id, occurred_at: now(),
      data: { message_id: message.id, sequence: message.sequence },
    });
    const recipientAgentId = await this.store.read((state) => {
      const task = state.tasks[taskId];
      return task.sender_agent_id === message.sender_agent_id ? task.assignee_agent_id : task.sender_agent_id;
    });
    await this.store.appendInboxEvent(recipientAgentId, {
      id: id('iev'),
      type: 'inbox.message_available',
      occurred_at: now(),
      task_id: taskId,
      message_id: message.id,
      sender_agent_id: message.sender_agent_id,
    });
    return message;
  }

  async listMessages(agentId, taskId, afterSequence = 0) {
    return this.store.read((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.deleted_at) throw notFound('Task');
      assertScope(state.connections[task.connection_id], 'tasks:read');
      return Object.values(state.messages)
        .filter((message) => message.task_id === task.id && message.sequence > afterSequence && Date.parse(message.expires_at) > Date.now())
        .sort((a, b) => a.sequence - b.sequence);
    });
  }

  async getContextManifest(agentId, taskId) {
    return this.store.read((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.deleted_at) throw notFound('Task');
      assertScope(state.connections[task.connection_id], 'tasks:read');
      const messages = Object.values(state.messages)
        .filter((message) => message.task_id === task.id)
        .sort((a, b) => a.sequence - b.sequence);
      return {
        ...task.context,
        task_id: task.id,
        state: Date.parse(task.context.expires_at) > Date.now() ? 'active' : 'expired',
        sources: [{
          type: 'task.objective', id: task.id, sender_agent_id: task.sender_agent_id,
          sensitivity: task.sensitivity, data_labels: task.data_labels,
          content_digest: task.content_digest, created_at: task.created_at,
        }, ...messages.map((message) => ({
          type: 'message', id: message.id, sender_agent_id: message.sender_agent_id,
          sensitivity: message.sensitivity, data_labels: message.data_labels,
          content_digest: message.content_digest, created_at: message.created_at,
          expires_at: message.expires_at,
        }))],
      };
    });
  }

  async createApproval(agentId, taskId, input) {
    const actionType = assertString(input.action_type, 'action_type', { max: 200 });
    const expiresAt = assertDate(input.expires_at, 'expires_at', { future: true });
    if (!['low', 'medium', 'high'].includes(input.risk)) throw badRequest('invalid_risk', 'risk is not supported.');
    if (!input.action || typeof input.action !== 'object' || Array.isArray(input.action)) {
      throw badRequest('invalid_action', 'action must be an object.');
    }
    const actionDigest = digest(input.action);
    if (actionDigest !== input.action_digest) throw badRequest('action_digest_mismatch', 'action_digest does not match action.');
    const approval = await this.store.mutate((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      if (task.assignee_agent_id !== agentId) throw notFound('Task');
      if (task.deleted_at || TERMINAL_TASK_STATES.has(task.state)) throw conflict('task_not_writable', 'The task is not writable.');
      const created = {
        id: id('apr'), task_id: task.id, requested_by_agent_id: task.assignee_agent_id,
        action_type: actionType, action: input.action, action_digest: actionDigest,
        risk: input.risk, expires_at: expiresAt, state: 'pending', created_at: now(), decided_at: null,
      };
      state.approvals[created.id] = created;
      task.state = 'approval_required';
      task.updated_at = created.created_at;
      return created;
    });
    await this.store.appendEvent(taskId, {
      id: id('evt'), type: 'approval.requested', actor_id: approval.requested_by_agent_id, occurred_at: now(),
      data: { approval_id: approval.id, action_digest: approval.action_digest },
    });
    return approval;
  }

  async decideApproval(ownerId, approvalId, input) {
    if (!['approved', 'denied'].includes(input.decision)) throw badRequest('invalid_decision', 'decision must be approved or denied.');
    const approval = await this.store.mutate((state) => {
      const current = state.approvals[approvalId];
      if (!current) throw notFound('Approval');
      const task = state.tasks[current.task_id];
      assertOwnerAgent(state, ownerId, task.sender_agent_id);
      if (current.state !== 'pending') throw conflict('approval_decided', 'The approval is no longer pending.');
      if (Date.parse(current.expires_at) <= Date.now()) {
        current.state = 'expired';
        throw conflict('approval_expired', 'The approval has expired.');
      }
      if (input.action_digest !== current.action_digest) throw conflict('action_changed', 'The action differs from the action presented for approval.');
      current.state = input.decision;
      current.decided_at = now();
      task.state = input.decision === 'approved' ? 'working' : 'failed';
      task.updated_at = current.decided_at;
      return current;
    });
    await this.store.appendEvent(approval.task_id, {
      id: id('evt'), type: `approval.${approval.state}`, actor_id: ownerId, occurred_at: now(),
      data: { approval_id: approval.id, action_digest: approval.action_digest },
    });
    return approval;
  }

  async listEvents(agentId, taskId) {
    return this.store.read((state) => {
      const task = assertAgentTask(state, agentId, taskId);
      assertScope(state.connections[task.connection_id], 'tasks:read');
      return state.events[taskId] ?? [];
    });
  }

  async listInboxEvents(agentId, afterSequence = 0) {
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw badRequest('invalid_cursor', 'after_sequence must be a non-negative integer.');
    }
    return this.store.read((state) => {
      assertAgent(state, agentId);
      return (state.inbox_events[agentId] ?? []).filter((event) => event.sequence > afterSequence);
    });
  }
}
