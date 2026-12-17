import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function positiveInteger(value, fallback, name, maximum) {
  if (value == null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return parsed;
}

function options(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!argument.startsWith('--')) throw new Error(`Unknown argument: ${argument}`);
    const [name, inlineValue] = argument.slice(2).split('=', 2);
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue == null) index += 1;
    parsed[name] = value;
  }
  const store = parsed.store ?? 'memory';
  if (!['memory', 'json'].includes(store)) throw new Error('--store must be memory or json.');
  return {
    tasks: positiveInteger(parsed.tasks, 100, '--tasks', 5_000),
    concurrency: positiveInteger(parsed.concurrency, 10, '--concurrency', 200),
    store,
  };
}

function percentile(values, percentage) {
  if (values.length === 0) return 0;
  const ordered = [...values].sort((a, b) => a - b);
  return ordered[Math.max(0, Math.ceil((percentage / 100) * ordered.length) - 1)];
}

function summary(values) {
  return {
    count: values.length,
    p50_ms: Number(percentile(values, 50).toFixed(2)),
    p95_ms: Number(percentile(values, 95).toFixed(2)),
    p99_ms: Number(percentile(values, 99).toFixed(2)),
    max_ms: Number(Math.max(0, ...values).toFixed(2)),
  };
}

async function runPool(total, concurrency, operation) {
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(total, concurrency) }, async () => {
    while (cursor < total) {
      const index = cursor;
      cursor += 1;
      await operation(index);
    }
  }));
}

async function main() {
  const config = options(process.argv.slice(2));
  const temporaryDirectory = config.store === 'json'
    ? await mkdtemp(join(tmpdir(), 'cross-agent-network-mcp-stress-'))
    : null;
  const dataFile = temporaryDirectory ? join(temporaryDirectory, 'relay.json') : ':memory:';
  const worker = new Worker(new URL('./stress-server-worker.mjs', import.meta.url), { workerData: { dataFile } });
  const port = await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.on('message', (message) => { if (message?.type === 'ready') resolve(message.port); });
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`Stress server worker exited with code ${code}.`)); });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  let requestNumber = 0;
  const errors = [];
  const flowLatencies = [];
  const measurements = new Map();
  let clientA;
  let clientB;

  const record = (label, duration) => {
    const values = measurements.get(label) ?? [];
    values.push(duration);
    measurements.set(label, values);
  };

  async function control(owner, method, path, body) {
    requestNumber += 1;
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer dev_owner_${owner}`,
        'content-type': 'application/json',
        'idempotency-key': `mcp-stress-control-${String(requestNumber).padStart(10, '0')}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const payload = text ? JSON.parse(text) : null;
    if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${payload?.detail ?? text}`);
    return payload;
  }

  async function makeAgent(owner, name) {
    const agent = await control(owner, 'POST', '/v1/agents', { name, provider: 'openai.dot' });
    const credential = await control(owner, 'POST', `/v1/agents/${agent.id}/credential`);
    return { agent, token: credential.access_token };
  }

  async function makeClient(name, token) {
    const client = new Client({ name, version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }));
    return client;
  }

  async function call(client, name, args, measured = true) {
    const startedAt = performance.now();
    const response = await client.callTool({ name, arguments: args });
    if (measured) record(name, performance.now() - startedAt);
    if (response.isError) throw new Error(`${name} failed: ${response.structuredContent?.error?.message ?? 'Unknown error'}`);
    return response.structuredContent;
  }

  try {
    const dotA = await makeAgent('mcp_stress_a', 'MCP Stress Dot A');
    const dotB = await makeAgent('mcp_stress_b', 'MCP Stress Dot B');
    clientA = await makeClient('mcp-stress-a', dotA.token);
    clientB = await makeClient('mcp-stress-b', dotB.token);
    await call(clientA, 'agent_lease_renew', { lease_seconds: 300 }, false);
    await call(clientB, 'agent_lease_renew', { lease_seconds: 300 }, false);
    const grant = {
      scopes: ['tasks:create', 'tasks:read', 'messages:send'],
      allowed_skills: ['stress.echo'],
      denied_data: ['credentials', 'private_memory'],
      max_tasks_per_hour: config.tasks + 100,
      max_artifact_bytes: 0,
      human_approval: [],
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    };
    const connection = await call(clientA, 'connection_request', {
      to_agent_id: dotB.agent.id,
      proposed_grant: grant,
      privacy_mode: 'managed',
      idempotency_key: 'mcp-stress-connect-0001',
    }, false);
    await call(clientB, 'connection_accept', {
      connection_id: connection.id,
      grant,
      idempotency_key: 'mcp-stress-accept-0001',
    }, false);

    const rssBefore = process.memoryUsage().rss;
    const startedAt = performance.now();
    let succeeded = 0;
    await runPool(config.tasks, config.concurrency, async (index) => {
      const flowStartedAt = performance.now();
      try {
        const task = await call(clientA, 'task_send', {
          connection_id: connection.id,
          assignee_agent_id: dotB.agent.id,
          objective: `Return the bounded MCP stress result for request ${index}.`,
          sensitivity: 'internal',
          data_labels: ['synthetic_test'],
          context: { purpose: 'stress.echo', memory: 'ephemeral' },
          budget: { max_messages: 2, max_hops: 2, max_elapsed_seconds: 3600 },
          idempotency_key: `mcp-stress-send-${String(index).padStart(8, '0')}`,
        });
        const claimed = await call(clientB, 'task_claim', {
          task_id: task.id,
          visibility_timeout_seconds: 60,
        });
        await call(clientB, 'task_ack', { task_id: task.id, claim_token: claimed.delivery.claim_token });
        await call(clientB, 'message_reply', {
          task_id: task.id,
          parts: [{ text: `Synthetic MCP result ${index}` }],
          sensitivity: 'internal',
          data_labels: ['synthetic_test'],
          idempotency_key: `mcp-stress-reply-${String(index).padStart(8, '0')}`,
        });
        const exchange = await call(clientA, 'task_get', { task_id: task.id });
        if (exchange.messages.length !== 1 || exchange.context_manifest.sources.length !== 2) {
          throw new Error('The exchange returned an invalid message or context count.');
        }
        succeeded += 1;
      } catch (error) {
        if (errors.length < 20) errors.push({ index, message: error.message });
      } finally {
        flowLatencies.push(performance.now() - flowStartedAt);
      }
    });
    const durationMs = performance.now() - startedAt;
    const rssAfter = process.memoryUsage().rss;
    let dataFileBytes = 0;
    if (temporaryDirectory) dataFileBytes = (await stat(dataFile)).size;
    const totalRequests = [...measurements.values()].reduce((count, values) => count + values.length, 0);
    const output = {
      configuration: { ...config, protocol: 'mcp-streamable-http' },
      result: {
        attempted_flows: config.tasks,
        successful_flows: succeeded,
        failed_flows: config.tasks - succeeded,
        total_tool_calls: totalRequests,
        duration_ms: Number(durationMs.toFixed(2)),
        tool_calls_per_second: Number((totalRequests / (durationMs / 1000)).toFixed(2)),
        flows_per_second: Number((succeeded / (durationMs / 1000)).toFixed(2)),
      },
      flow_latency: summary(flowLatencies),
      tool_latency: Object.fromEntries([...measurements.entries()].map(([name, values]) => [name, summary(values)])),
      resources: {
        rss_before_mb: Number((rssBefore / 1_048_576).toFixed(2)),
        rss_after_mb: Number((rssAfter / 1_048_576).toFixed(2)),
        rss_delta_mb: Number(((rssAfter - rssBefore) / 1_048_576).toFixed(2)),
        data_file_bytes: dataFileBytes,
      },
      errors,
    };
    console.log(JSON.stringify(output, null, 2));
    if (errors.length > 0) process.exitCode = 1;
  } finally {
    await Promise.allSettled([clientA?.close(), clientB?.close()]);
    await new Promise((resolve) => {
      worker.once('exit', resolve);
      worker.postMessage({ type: 'stop' });
    });
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
