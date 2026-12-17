import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createNetServer } from 'node:net';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHttpServer } from '../src/http.js';
import { createMcpHttpHandler } from '../src/mcp.js';
import { OAuthService, sha256Text } from '../src/oauth.js';
import { RelayService } from '../src/service.js';
import { JsonStore } from '../src/store.js';

let server;
let store;
let oauth;
let baseUrl;
let enrollmentCode;
let callbackOrigin;
const clients = [];

async function availablePort() {
  const probe = createNetServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function form(path, fields, options = {}) {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
    ...options,
  });
}

async function beginAuthorization(client, challenge, state = 'oauth-test-state') {
  const authorize = new URL('/authorize', baseUrl);
  authorize.searchParams.set('response_type', 'code');
  authorize.searchParams.set('client_id', client.client_id);
  authorize.searchParams.set('redirect_uri', client.redirect_uris[0]);
  authorize.searchParams.set('code_challenge', challenge);
  authorize.searchParams.set('code_challenge_method', 'S256');
  authorize.searchParams.set('scope', 'can:agent');
  authorize.searchParams.set('resource', `${baseUrl}/mcp`);
  authorize.searchParams.set('state', state);
  const response = await fetch(authorize);
  const page = await response.text();
  assert.equal(response.status, 200);
  const requestId = /name="request_id" value="([^"]+)"/.exec(page)?.[1];
  assert.match(requestId, /^authreq_/);
  return requestId;
}

before(async () => {
  const port = await availablePort();
  const callbackPort = await availablePort();
  baseUrl = `http://127.0.0.1:${port}`;
  callbackOrigin = `http://127.0.0.1:${callbackPort}`;
  enrollmentCode = `enroll_${randomBytes(32).toString('base64url')}`;
  store = new JsonStore(':memory:');
  const service = new RelayService(store);
  oauth = new OAuthService({
    store,
    publicBaseUrl: baseUrl,
    allowedRedirectOrigins: [callbackOrigin],
  });
  await oauth.ensureBootstrapEnrollment({
    codeHash: sha256Text(enrollmentCode),
    agentId: 'agt_oauth_public_dot_0001',
    ownerId: 'owner_eve',
    name: 'Eve Dot',
    provider: 'openai.dot',
  });
  const mcpHandler = createMcpHttpHandler({
    service,
    store,
    oauthService: oauth,
    allowedHosts: ['127.0.0.1'],
    allowedOrigins: [],
    allowDevelopmentCredentials: false,
  });
  server = createHttpServer({
    service,
    store,
    oauthService: oauth,
    mcpHandler,
    allowDevelopmentCredentials: false,
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
});

after(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
  await new Promise((resolve) => server.close(resolve));
});

test('OAuth discovery, PKCE enrollment, refresh, revocation, and exact Dot identity work end to end', async () => {
  const protectedMetadata = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`).then((response) => response.json());
  assert.equal(protectedMetadata.resource, `${baseUrl}/mcp`);
  assert.deepEqual(protectedMetadata.scopes_supported, ['can:agent']);

  const authorizationMetadata = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then((response) => response.json());
  assert.equal(authorizationMetadata.code_challenge_methods_supported[0], 'S256');
  assert.equal(authorizationMetadata.token_endpoint_auth_methods_supported[0], 'none');

  const rejectedClient = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://attacker.example/callback'] }),
  });
  assert.equal(rejectedClient.status, 400);

  const registration = await fetch(`${baseUrl}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Dot OAuth integration test',
      redirect_uris: [`${callbackOrigin}/callback`],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  assert.equal(registration.status, 201);
  const oauthClient = await registration.json();

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  const requestId = await beginAuthorization(oauthClient, challenge);
  const authorizationRequest = await store.read((state) => state.oauth_authorization_requests[requestId]);
  const authorizationWindowMs = Date.parse(authorizationRequest.expires_at) - Date.parse(authorizationRequest.created_at);
  assert.ok(authorizationWindowMs >= 30 * 60 * 1000 - 1_000);
  assert.ok(authorizationWindowMs <= 30 * 60 * 1000 + 1_000);
  const approved = await form('/authorize', {
    request_id: requestId,
    enrollment_code: enrollmentCode,
  }, { redirect: 'manual' });
  assert.equal(approved.status, 302);
  const callback = new URL(approved.headers.get('location'));
  assert.equal(callback.origin, callbackOrigin);
  assert.equal(callback.searchParams.get('state'), 'oauth-test-state');
  assert.equal(callback.searchParams.get('iss'), `${baseUrl}/`);
  const authorizationCode = callback.searchParams.get('code');
  assert.match(authorizationCode, /^canac_/);

  const tokenResponse = await form('/token', {
    grant_type: 'authorization_code',
    client_id: oauthClient.client_id,
    code: authorizationCode,
    code_verifier: verifier,
    redirect_uri: oauthClient.redirect_uris[0],
    resource: `${baseUrl}/mcp`,
  });
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  assert.match(tokens.access_token, /^mcp_at_/);
  assert.match(tokens.refresh_token, /^mcp_rt_/);

  const client = new Client({ name: 'oauth-dot-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } },
  }));
  clients.push(client);
  const tools = await client.listTools();
  const profileDescriptor = tools.tools.find((tool) => tool.name === 'get_profile');
  assert.equal(profileDescriptor._meta['openai/profile'], true);
  assert.deepEqual(profileDescriptor._meta.securitySchemes, [{ type: 'oauth2', scopes: ['can:agent'] }]);
  const profile = await client.callTool({ name: 'get_profile', arguments: {} });
  assert.equal(profile.structuredContent.id, 'agt_oauth_public_dot_0001');
  assert.equal(profile.structuredContent.name, 'Eve Dot');

  const refreshedResponse = await form('/token', {
    grant_type: 'refresh_token',
    client_id: oauthClient.client_id,
    refresh_token: tokens.refresh_token,
    resource: `${baseUrl}/mcp`,
  });
  assert.equal(refreshedResponse.status, 200);
  const refreshed = await refreshedResponse.json();
  assert.notEqual(refreshed.access_token, tokens.access_token);
  assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

  const replayedRefresh = await form('/token', {
    grant_type: 'refresh_token',
    client_id: oauthClient.client_id,
    refresh_token: tokens.refresh_token,
    resource: `${baseUrl}/mcp`,
  });
  assert.equal(replayedRefresh.status, 400);
  assert.equal((await replayedRefresh.json()).error, 'invalid_grant');

  const secondVerifier = randomBytes(32).toString('base64url');
  const secondChallenge = createHash('sha256').update(secondVerifier, 'ascii').digest('base64url');
  const secondRequestId = await beginAuthorization(oauthClient, secondChallenge, 'second-attempt');
  const reusedEnrollment = await form('/authorize', {
    request_id: secondRequestId,
    enrollment_code: enrollmentCode,
  }, { redirect: 'manual' });
  assert.equal(reusedEnrollment.status, 403);

  await form('/revoke', {
    client_id: oauthClient.client_id,
    token: refreshed.access_token,
    token_type_hint: 'access_token',
  });
  const revoked = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${refreshed.access_token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(revoked.status, 401);
  assert.match(revoked.headers.get('www-authenticate'), /oauth-protected-resource\/mcp/);

  const persisted = await store.read((state) => JSON.stringify(state));
  assert.equal(persisted.includes(enrollmentCode), false);
  assert.equal(persisted.includes(authorizationCode), false);
  assert.equal(persisted.includes(tokens.access_token), false);
  assert.equal(persisted.includes(tokens.refresh_token), false);

  const restarted = await oauth.ensureBootstrapEnrollment({
    codeHash: sha256Text(enrollmentCode),
    agentId: 'agt_oauth_public_dot_0001',
    ownerId: 'owner_eve',
    name: 'Eve Dot',
    provider: 'openai.dot',
    expiresAt: '2000-01-01T00:00:00.000Z',
  });
  assert.equal(restarted.id, 'agt_oauth_public_dot_0001');
});

test('production MCP ingress rejects development owner and agent credentials', async () => {
  for (const token of ['dev_owner_eve', `can_${randomBytes(32).toString('base64url')}`]) {
    const response = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    assert.equal(response.status, 401);
  }
});
