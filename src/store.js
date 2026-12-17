import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function initialState() {
  return {
    version: 2,
    agents: {},
    agent_credentials: {},
    connections: {},
    tasks: {},
    messages: {},
    approvals: {},
    events: {},
    inbox_events: {},
    agent_leases: {},
    deliveries: {},
    idempotency: {},
    oauth_clients: {},
    oauth_authorization_requests: {},
    oauth_authorization_codes: {},
    oauth_access_tokens: {},
    oauth_refresh_tokens: {},
    oauth_enrollments: {},
    system: {},
  };
}

export function normalizeState(state) {
  return { ...initialState(), ...(state ?? {}), version: 2 };
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

export function eventDigest(event) {
  const { hash: _hash, ...unsigned } = event;
  return digest({ previous_hash: unsigned.previous_hash, event: unsigned });
}

export function verifyEventChain(events) {
  let previousHash = null;
  return events.every((event, index) => {
    const valid = event.sequence === index + 1
      && event.previous_hash === previousHash
      && event.hash === eventDigest(event);
    previousHash = event.hash;
    return valid;
  });
}

export class JsonStore {
  constructor(file = ':memory:') {
    this.file = file;
    this.state = initialState();
    this.loaded = false;
    this.writeChain = Promise.resolve();
    this.mutationChain = Promise.resolve();
    this.listeners = new Map();
    this.inboxListeners = new Map();
  }

  async load() {
    if (this.loaded) return;
    this.loaded = true;
    if (this.file === ':memory:') return;
    try {
      const parsed = JSON.parse(await readFile(this.file, 'utf8'));
      this.state = normalizeState(parsed);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async persist() {
    if (this.file === ':memory:') return;
    const snapshot = `${JSON.stringify(this.state, null, 2)}\n`;
    this.writeChain = this.writeChain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      await writeFile(temporary, snapshot, { mode: 0o600 });
      await rename(temporary, this.file);
    });
    await this.writeChain;
  }

  async mutate(operation) {
    await this.load();
    const run = async () => {
      const draft = structuredClone(this.state);
      const result = operation(draft);
      this.state = draft;
      await this.persist();
      return result;
    };
    const pending = this.mutationChain.then(run, run);
    this.mutationChain = pending.then(() => undefined, () => undefined);
    return pending;
  }

  async read(operation) {
    await this.load();
    await this.mutationChain;
    return operation(this.state);
  }

  async health() {
    await this.load();
    return true;
  }

  async appendEvent(taskId, input) {
    const event = await this.mutate((state) => {
      const events = state.events[taskId] ?? [];
      const previousHash = events.at(-1)?.hash ?? null;
      const event = {
        ...input,
        task_id: taskId,
        sequence: events.length + 1,
        previous_hash: previousHash,
      };
      event.hash = eventDigest(event);
      events.push(event);
      state.events[taskId] = events;
      return event;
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
}
