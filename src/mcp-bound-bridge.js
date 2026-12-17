import { createServer } from 'node:http';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

const host = '127.0.0.1';
const port = Number(process.env.PORT ?? 8791);
const relayUrl = new URL(process.env.CAN_RELAY_URL ?? 'http://127.0.0.1:8787/mcp');
const agentToken = process.env.CAN_AGENT_TOKEN;

if (!/^(?:can|aht)_[a-zA-Z0-9_-]{40,100}$/.test(agentToken ?? '')) {
  throw new Error('CAN_AGENT_TOKEN must contain one agent-scoped can_* credential.');
}
if (!['http:', 'https:'].includes(relayUrl.protocol)) {
  throw new Error('CAN_RELAY_URL must be an http or https MCP URL.');
}

const forward = relayUrl.protocol === 'https:' ? httpsRequest : httpRequest;
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailers', 'transfer-encoding', 'upgrade']);

const server = createServer((incoming, outgoing) => {
  const incomingUrl = new URL(incoming.url, `http://${incoming.headers.host ?? '127.0.0.1'}`);
  if (incomingUrl.pathname === '/health') {
    const payload = '{"status":"ok"}\n';
    outgoing.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store' });
    outgoing.end(payload);
    return;
  }
  if (incomingUrl.pathname !== '/mcp') {
    outgoing.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    outgoing.end('{"error":"not_found"}\n');
    return;
  }

  const headers = Object.fromEntries(Object.entries(incoming.headers)
    .filter(([name]) => !hopByHop.has(name.toLowerCase()) && name.toLowerCase() !== 'host' && name.toLowerCase() !== 'authorization'));
  headers.authorization = `Bearer ${agentToken}`;
  headers.host = relayUrl.host;

  const upstream = forward(relayUrl, { method: incoming.method, headers }, (upstreamResponse) => {
    const responseHeaders = Object.fromEntries(Object.entries(upstreamResponse.headers)
      .filter(([name]) => !hopByHop.has(name.toLowerCase())));
    outgoing.writeHead(upstreamResponse.statusCode ?? 502, responseHeaders);
    upstreamResponse.pipe(outgoing);
  });
  upstream.on('error', () => {
    if (!outgoing.headersSent) outgoing.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    outgoing.end('{"error":"relay_unavailable"}\n');
  });
  incoming.pipe(upstream);
});

server.listen(port, host, () => {
  console.log(`Agent-bound MCP bridge listening on http://${host}:${server.address().port}/mcp`);
  console.log(`Forwarding to ${relayUrl.origin}${relayUrl.pathname}; the agent credential is injected locally and never exposed as a tool argument.`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
