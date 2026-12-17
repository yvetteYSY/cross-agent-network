import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const relayBaseUrl = new URL(process.env.CAN_RELAY_BASE_URL ?? 'http://127.0.0.1:8787');
const owner = process.env.CAN_DOT_OWNER ?? 'local-dot';
const existingAgentId = process.env.CAN_DOT_AGENT_ID;
const bridgePort = Number(process.env.CAN_DOT_BRIDGE_PORT ?? 8791);

if (!['http:', 'https:'].includes(relayBaseUrl.protocol)) {
  throw new Error('CAN_RELAY_BASE_URL must use http or https.');
}
if (!/^[a-zA-Z0-9_-]{1,100}$/.test(owner)) {
  throw new Error('CAN_DOT_OWNER may contain only letters, digits, underscores, and hyphens.');
}
if (existingAgentId && !/^agt_[a-f0-9]{32}$/.test(existingAgentId)) {
  throw new Error('CAN_DOT_AGENT_ID must be a Cross-Agent Network agent ID.');
}
if (!Number.isInteger(bridgePort) || bridgePort < 1024 || bridgePort > 65535) {
  throw new Error('CAN_DOT_BRIDGE_PORT must be an integer between 1024 and 65535.');
}

let requestNumber = 0;

async function control(method, path, body) {
  requestNumber += 1;
  const response = await fetch(new URL(path, relayBaseUrl), {
    method,
    headers: {
      authorization: `Bearer dev_owner_${owner}`,
      'content-type': 'application/json',
      'idempotency-key': `dot-runtime-${Date.now()}-${requestNumber}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const responseText = await response.text();
  let parsed;
  try {
    parsed = responseText ? JSON.parse(responseText) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    throw new Error(`${method} ${path} failed (${response.status}): ${parsed?.detail ?? 'relay request failed'}`);
  }
  return parsed;
}

const agent = existingAgentId
  ? await control('GET', `/v1/agents/${existingAgentId}`)
  : await control('POST', '/v1/agents', { name: 'ChatGPT Dot', provider: 'openai.dot' });
const credential = await control('POST', `/v1/agents/${agent.id}/credential`);

const presenceClient = new Client({ name: 'cross-agent-network-dot-runtime', version: '0.3.0' });
await presenceClient.connect(new StreamableHTTPClientTransport(new URL('/mcp', relayBaseUrl), {
  requestInit: { headers: { authorization: `Bearer ${credential.access_token}` } },
}));
const renewLease = async () => {
  await presenceClient.callTool({ name: 'agent_lease_renew', arguments: { lease_seconds: 300 } });
};
await renewLease();
const leaseTimer = setInterval(() => {
  renewLease().catch(() => console.error('Dot reachability lease renewal failed; the runtime will retry.'));
}, 120_000);

const bridge = spawn(process.execPath, ['src/mcp-bound-bridge.js'], {
  cwd: projectRoot,
  env: {
    PATH: process.env.PATH ?? '',
    PORT: String(bridgePort),
    CAN_RELAY_URL: new URL('/mcp', relayBaseUrl).href,
    CAN_AGENT_TOKEN: credential.access_token,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

bridge.stdout.pipe(process.stdout);
bridge.stderr.pipe(process.stderr);

bridge.once('spawn', () => {
  console.log(JSON.stringify({
    status: 'starting',
    agent_id: agent.id,
    bridge_url: `http://127.0.0.1:${bridgePort}/mcp`,
    credential_exposure: 'The agent credential is held only in process memory and is not printed.',
  }, null, 2));
});

bridge.once('exit', (code, signal) => {
  clearInterval(leaseTimer);
  presenceClient.close().catch(() => {});
  if (code !== 0 && signal == null) process.exitCode = code ?? 1;
});

const shutdown = (signal) => {
  if (!bridge.killed) bridge.kill(signal);
};
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
