import { createHttpServer } from './http.js';
import { createMcpHttpHandler } from './mcp.js';
import { RelayService } from './service.js';
import { JsonStore } from './store.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8787);
const dataFile = process.env.CROSS_AGENT_NETWORK_DATA_FILE
  ?? process.env.CONVEIL_DATA_FILE
  ?? process.env.AGENT_HTTP_DATA_FILE
  ?? 'data/relay.json';
const maxBodyBytes = Number(process.env.CROSS_AGENT_NETWORK_MAX_BODY_BYTES
  ?? process.env.CONVEIL_MAX_BODY_BYTES
  ?? process.env.AGENT_HTTP_MAX_BODY_BYTES
  ?? 1_048_576);

const store = new JsonStore(dataFile);
await store.load();
const service = new RelayService(store);
const mcpHandler = createMcpHttpHandler({ service, store });
const server = createHttpServer({ service, store, mcpHandler, maxBodyBytes });

server.listen(port, host, () => {
  console.log(`Cross-Agent Network listening on http://${host}:${port}`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
