import { createHttpServer } from './http.js';
import { createMcpHttpHandler } from './mcp.js';
import { OAuthService } from './oauth.js';
import { PostgresStore, postgresSslFromEnvironment } from './postgres-store.js';
import { RelayService } from './service.js';
import { JsonStore } from './store.js';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 8787);
const production = process.env.NODE_ENV === 'production';
const publicBaseUrl = process.env.CROSS_AGENT_NETWORK_PUBLIC_BASE_URL ?? null;
const databaseUrl = process.env.DATABASE_URL ?? null;
const dataFile = process.env.CROSS_AGENT_NETWORK_DATA_FILE
  ?? process.env.CONVEIL_DATA_FILE
  ?? process.env.AGENT_HTTP_DATA_FILE
  ?? 'data/relay.json';
const maxBodyBytes = Number(process.env.CROSS_AGENT_NETWORK_MAX_BODY_BYTES
  ?? process.env.CONVEIL_MAX_BODY_BYTES
  ?? process.env.AGENT_HTTP_MAX_BODY_BYTES
  ?? 1_048_576);

if (production && !publicBaseUrl) {
  throw new Error('CROSS_AGENT_NETWORK_PUBLIC_BASE_URL is required in production.');
}
if (production && !databaseUrl) {
  throw new Error('DATABASE_URL is required in production; the JSON store is development-only.');
}

const store = databaseUrl
  ? new PostgresStore(databaseUrl, {
    ssl: postgresSslFromEnvironment(),
    maxConnections: Number(process.env.CROSS_AGENT_NETWORK_DATABASE_POOL_SIZE ?? 10),
  })
  : new JsonStore(dataFile);
await store.load();
const service = new RelayService(store);
const oauthService = publicBaseUrl ? new OAuthService({
  store,
  publicBaseUrl,
  allowedRedirectOrigins: (process.env.CROSS_AGENT_NETWORK_ALLOWED_OAUTH_REDIRECT_ORIGINS ?? 'https://chatgpt.com')
    .split(',').map((value) => value.trim()).filter(Boolean),
  trustProxy: process.env.CROSS_AGENT_NETWORK_TRUST_PROXY === 'true',
}) : null;
const allowDevelopmentCredentials = !production
  && process.env.CROSS_AGENT_NETWORK_ALLOW_DEVELOPMENT_CREDENTIALS !== 'false';

if (oauthService && process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_CODE_SHA256) {
  const bootstrapAgent = await oauthService.ensureBootstrapEnrollment({
    codeHash: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_CODE_SHA256,
    agentId: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_AGENT_ID,
    ownerId: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_OWNER_ID ?? 'owner_bootstrap',
    name: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_AGENT_NAME ?? 'My Dot',
    provider: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_AGENT_PROVIDER ?? 'openai.dot',
    expiresAt: process.env.CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_EXPIRES_AT ?? null,
  });
  console.log(`One-time OAuth enrollment is configured for agent ${bootstrapAgent.id}.`);
} else if (production) {
  throw new Error('CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_CODE_SHA256 is required for the first production Dot connection.');
}

const allowedHosts = publicBaseUrl
  ? [new URL(publicBaseUrl).hostname]
  : null;
const mcpHandler = createMcpHttpHandler({
  service,
  store,
  oauthService,
  allowedHosts,
  allowedOrigins: production ? [] : null,
  allowDevelopmentCredentials,
});
const server = createHttpServer({
  service,
  store,
  mcpHandler,
  oauthService,
  maxBodyBytes,
  allowDevelopmentCredentials,
});

server.listen(port, host, () => {
  console.log(`Cross-Agent Network listening on http://${host}:${port}`);
});

const shutdown = () => server.close(async () => {
  if (typeof store.close === 'function') await store.close();
  process.exit(0);
});
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
