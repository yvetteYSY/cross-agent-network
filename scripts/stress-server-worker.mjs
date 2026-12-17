import { parentPort, workerData } from 'node:worker_threads';
import { createHttpServer } from '../src/http.js';
import { createMcpHttpHandler } from '../src/mcp.js';
import { RelayService } from '../src/service.js';
import { JsonStore } from '../src/store.js';

const store = new JsonStore(workerData.dataFile);
await store.load();
const service = new RelayService(store);
const mcpHandler = createMcpHttpHandler({ service, store });
const server = createHttpServer({ service, store, mcpHandler });

server.listen(0, '127.0.0.1', () => {
  parentPort.postMessage({ type: 'ready', port: server.address().port });
});

parentPort.once('message', (message) => {
  if (message?.type !== 'stop') return;
  server.close(() => parentPort.close());
});
