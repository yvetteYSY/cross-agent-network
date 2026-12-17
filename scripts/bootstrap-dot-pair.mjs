const relayBaseUrl = process.env.CAN_RELAY_BASE_URL ?? 'http://127.0.0.1:8787';
const ownerA = process.env.CAN_DOT_A_OWNER ?? 'dot-a';
const ownerB = process.env.CAN_DOT_B_OWNER ?? 'dot-b';

let requestNumber = 0;

async function request(owner, method, path, body) {
  requestNumber += 1;
  const response = await fetch(`${relayBaseUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer dev_owner_${owner}`,
      'content-type': 'application/json',
      'idempotency-key': `dot-bootstrap-${Date.now()}-${requestNumber}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  if (!response.ok) throw new Error(`${method} ${path} failed (${response.status}): ${parsed?.detail ?? text}`);
  return parsed;
}

async function create(owner, name) {
  const agent = await request(owner, 'POST', '/v1/agents', { name, provider: 'openai.dot' });
  const credential = await request(owner, 'POST', `/v1/agents/${agent.id}/credential`);
  return { agent_id: agent.id, access_token: credential.access_token };
}

const dotA = await create(ownerA, 'Dot A');
const dotB = await create(ownerB, 'Dot B');

console.log(JSON.stringify({
  warning: 'Credentials are printed once. Keep them in separate local secret stores; never paste them into a chat, task, repository, or screenshot.',
  relay_mcp_url: `${relayBaseUrl}/mcp`,
  dot_a: dotA,
  dot_b: dotB,
}, null, 2));
