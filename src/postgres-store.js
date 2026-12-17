import pg from 'pg';
import { eventDigest, initialState, normalizeState } from './store.js';

const { Pool } = pg;

export class PostgresStore {
  constructor(connectionString, options = {}) {
    if (!connectionString) throw new Error('DATABASE_URL is required for PostgresStore.');
    this.pool = new Pool({
      connectionString,
      ssl: options.ssl,
      max: options.maxConnections ?? 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      application_name: 'cross-agent-network',
    });
    this.loaded = false;
    this.loadPromise = null;
    this.mutationChain = Promise.resolve();
    this.listeners = new Map();
    this.inboxListeners = new Map();
  }

  async load() {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      const client = await this.pool.connect();
      try {
        await client.query(`
          CREATE TABLE IF NOT EXISTS cross_agent_network_state (
            singleton_id smallint PRIMARY KEY CHECK (singleton_id = 1),
            revision bigint NOT NULL DEFAULT 0,
            state jsonb NOT NULL,
            updated_at timestamptz NOT NULL DEFAULT now()
          )
        `);
        await client.query(
          `INSERT INTO cross_agent_network_state (singleton_id, state)
           VALUES (1, $1::jsonb)
           ON CONFLICT (singleton_id) DO NOTHING`,
          [JSON.stringify(initialState())],
        );
        this.loaded = true;
      } finally {
        client.release();
      }
    })();
    try {
      await this.loadPromise;
    } finally {
      this.loadPromise = null;
    }
  }

  async mutate(operation) {
    await this.load();
    const run = async () => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        const selected = await client.query(
          'SELECT state FROM cross_agent_network_state WHERE singleton_id = 1 FOR UPDATE',
        );
        const draft = structuredClone(normalizeState(selected.rows[0].state));
        const result = operation(draft);
        await client.query(
          `UPDATE cross_agent_network_state
           SET state = $1::jsonb, revision = revision + 1, updated_at = now()
           WHERE singleton_id = 1`,
          [JSON.stringify(draft)],
        );
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };
    const pending = this.mutationChain.then(run, run);
    this.mutationChain = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async read(operation) {
    await this.load();
    await this.mutationChain;
    const selected = await this.pool.query(
      'SELECT state FROM cross_agent_network_state WHERE singleton_id = 1',
    );
    return operation(normalizeState(selected.rows[0].state));
  }

  async health() {
    await this.load();
    await this.pool.query('SELECT 1');
    return true;
  }

  async appendEvent(taskId, input) {
    const event = await this.mutate((state) => {
      const events = state.events[taskId] ?? [];
      const previousHash = events.at(-1)?.hash ?? null;
      const created = {
        ...input,
        task_id: taskId,
        sequence: events.length + 1,
        previous_hash: previousHash,
      };
      created.hash = eventDigest(created);
      events.push(created);
      state.events[taskId] = events;
      return created;
    });
    for (const listener of this.listeners.get(taskId) ?? []) listener(event);
    return event;
  }

  subscribe(taskId, listener) {
    const listeners = this.listeners.get(taskId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(taskId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(taskId);
    };
  }

  async appendInboxEvent(agentId, input) {
    const event = await this.mutate((state) => {
      const events = state.inbox_events[agentId] ?? [];
      const created = {
        ...input,
        agent_id: agentId,
        sequence: events.length + 1,
      };
      events.push(created);
      state.inbox_events[agentId] = events;
      return created;
    });
    for (const listener of this.inboxListeners.get(agentId) ?? []) listener(event);
    return event;
  }

  subscribeInbox(agentId, listener) {
    const listeners = this.inboxListeners.get(agentId) ?? new Set();
    listeners.add(listener);
    this.inboxListeners.set(agentId, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.inboxListeners.delete(agentId);
    };
  }

  async close() {
    await this.pool.end();
  }
}

export function postgresSslFromEnvironment(value = process.env.CROSS_AGENT_NETWORK_DATABASE_SSL ?? 'disable') {
  if (value === 'disable') return false;
  if (value === 'require') return { rejectUnauthorized: true };
  if (value === 'no-verify') return { rejectUnauthorized: false };
  throw new Error('CROSS_AGENT_NETWORK_DATABASE_SSL must be disable, require, or no-verify.');
}
