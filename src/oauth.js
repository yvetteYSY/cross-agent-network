import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { unauthorized } from './errors.js';
import { digest } from './store.js';

const DEFAULT_SCOPE = 'can:agent';
const ACCESS_TOKEN_SECONDS = 15 * 60;
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
const AUTHORIZATION_REQUEST_SECONDS = 30 * 60;
const AUTHORIZATION_CODE_SECONDS = 5 * 60;
const MAX_OAUTH_BODY_BYTES = 64 * 1024;

class OAuthError extends Error {
  constructor(error, description, status = 400) {
    super(description);
    this.name = 'OAuthError';
    this.error = error;
    this.description = description;
    this.status = status;
  }
}

function now() {
  return new Date().toISOString();
}

function future(seconds) {
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function opaque(prefix, bytes = 32) {
  return `${prefix}_${randomBytes(bytes).toString('base64url')}`;
}

export function sha256Text(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function pkceChallenge(verifier) {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function safeEqual(left, right) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function canonicalResource(value) {
  const url = new URL(value);
  url.hash = '';
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href;
}

function parseScopes(value) {
  const requested = typeof value === 'string' && value.trim() ? value.trim().split(/\s+/) : [DEFAULT_SCOPE];
  const unique = [...new Set(requested)];
  if (unique.length !== 1 || unique[0] !== DEFAULT_SCOPE) {
    throw new OAuthError('invalid_scope', `Only the ${DEFAULT_SCOPE} scope is supported.`);
  }
  return unique;
}

async function readBody(request, limit = MAX_OAUTH_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new OAuthError('invalid_request', 'The OAuth request body is too large.', 413);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function json(response, status, body, headers = {}) {
  const payload = `${JSON.stringify(body)}\n`;
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(payload);
}

function html(response, status, body) {
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    pragma: 'no-cache',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  });
  response.end(body);
}

function oauthFailure(response, error) {
  const known = error instanceof OAuthError
    ? error
    : new OAuthError('server_error', 'The authorization request could not be completed.', 500);
  json(response, known.status, { error: known.error, error_description: known.description });
}

class SlidingWindowRateLimiter {
  constructor() {
    this.entries = new Map();
  }

  check(key, maximum, windowMs) {
    const cutoff = Date.now() - windowMs;
    const current = (this.entries.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
    if (current.length >= maximum) return false;
    current.push(Date.now());
    this.entries.set(key, current);
    return true;
  }
}

function requestIp(request, trustProxy) {
  if (trustProxy && typeof request.headers['x-forwarded-for'] === 'string') {
    return request.headers['x-forwarded-for'].split(',')[0].trim();
  }
  return request.socket.remoteAddress ?? 'unknown';
}

function validateRedirectUri(value, allowedOrigins) {
  let redirect;
  try {
    redirect = new URL(value);
  } catch {
    throw new OAuthError('invalid_redirect_uri', 'redirect_uris must contain absolute URLs.');
  }
  const localHttp = redirect.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(redirect.hostname);
  if (redirect.protocol !== 'https:' && !localHttp) {
    throw new OAuthError('invalid_redirect_uri', 'Redirect URIs must use HTTPS, except for localhost development clients.');
  }
  if (redirect.username || redirect.password || redirect.hash) {
    throw new OAuthError('invalid_redirect_uri', 'Redirect URIs cannot contain credentials or fragments.');
  }
  if (allowedOrigins.length > 0 && !allowedOrigins.includes(redirect.origin)) {
    throw new OAuthError('invalid_redirect_uri', `Redirect origin ${redirect.origin} is not allowed.`);
  }
  return redirect.href;
}

function cleanupOAuthState(state) {
  const current = Date.now();
  for (const key of ['oauth_authorization_requests', 'oauth_authorization_codes', 'oauth_access_tokens', 'oauth_refresh_tokens']) {
    for (const [recordKey, record] of Object.entries(state[key])) {
      if (Date.parse(record.expires_at) <= current) delete state[key][recordKey];
    }
  }
}

export class OAuthService {
  constructor({ store, publicBaseUrl, allowedRedirectOrigins = ['https://chatgpt.com'], trustProxy = false }) {
    this.store = store;
    this.publicBaseUrl = new URL(publicBaseUrl);
    if (this.publicBaseUrl.search || this.publicBaseUrl.hash) {
      throw new Error('CROSS_AGENT_NETWORK_PUBLIC_BASE_URL cannot contain a query string or fragment.');
    }
    if (this.publicBaseUrl.pathname !== '/' && this.publicBaseUrl.pathname !== '') {
      throw new Error('CROSS_AGENT_NETWORK_PUBLIC_BASE_URL must be an origin without a path.');
    }
    if (this.publicBaseUrl.protocol !== 'https:' && !['127.0.0.1', 'localhost'].includes(this.publicBaseUrl.hostname)) {
      throw new Error('CROSS_AGENT_NETWORK_PUBLIC_BASE_URL must use HTTPS outside localhost.');
    }
    this.issuer = this.publicBaseUrl.href;
    this.resource = canonicalResource(new URL('/mcp', this.publicBaseUrl).href);
    this.resourceMetadataUrl = new URL('/.well-known/oauth-protected-resource/mcp', this.publicBaseUrl).href;
    this.allowedRedirectOrigins = allowedRedirectOrigins;
    this.trustProxy = trustProxy;
    this.rateLimiter = new SlidingWindowRateLimiter();
  }

  get authorizationServerMetadata() {
    return {
      issuer: this.issuer,
      authorization_endpoint: new URL('/authorize', this.publicBaseUrl).href,
      token_endpoint: new URL('/token', this.publicBaseUrl).href,
      registration_endpoint: new URL('/register', this.publicBaseUrl).href,
      revocation_endpoint: new URL('/revoke', this.publicBaseUrl).href,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [DEFAULT_SCOPE],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: false,
      service_documentation: new URL('/docs/oauth', this.publicBaseUrl).href,
    };
  }

  get protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.issuer],
      scopes_supported: [DEFAULT_SCOPE],
      resource_name: 'Cross-Agent Network',
      resource_documentation: new URL('/docs/oauth', this.publicBaseUrl).href,
    };
  }

  challenge(error = null, description = null) {
    const parts = [`Bearer resource_metadata="${this.resourceMetadataUrl}"`, `scope="${DEFAULT_SCOPE}"`];
    if (error) parts.push(`error="${error}"`);
    if (description) parts.push(`error_description="${description.replaceAll('"', '')}"`);
    return parts.join(', ');
  }

  async ensureBootstrapEnrollment({ codeHash, agentId, ownerId, name, provider, expiresAt = null }) {
    if (!/^[a-f0-9]{64}$/.test(codeHash ?? '')) {
      throw new Error('CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_CODE_SHA256 must be a lowercase SHA-256 hex digest.');
    }
    if (!/^agt_[a-zA-Z0-9_-]{16,100}$/.test(agentId)) throw new Error('The bootstrap agent ID is invalid.');
    if (!/^owner_[a-zA-Z0-9_-]{1,100}$/.test(ownerId)) throw new Error('The bootstrap owner ID is invalid.');
    if (!/^[a-z][a-z0-9._-]{0,63}$/.test(provider)) throw new Error('The bootstrap provider is invalid.');
    const expiry = expiresAt ?? future(7 * 24 * 60 * 60);
    return this.store.mutate((state) => {
      cleanupOAuthState(state);
      const existingAgent = state.agents[agentId];
      if (existingAgent && (existingAgent.owner_id !== ownerId || existingAgent.provider !== provider)) {
        throw new Error('The configured bootstrap agent ID already belongs to a different identity.');
      }
      if (!existingAgent) {
        state.agents[agentId] = {
          id: agentId,
          owner_id: ownerId,
          name,
          provider,
          agent_card_url: null,
          public_key: null,
          created_at: now(),
        };
      }
      if (!state.oauth_enrollments[codeHash]) {
        if (Number.isNaN(Date.parse(expiry)) || Date.parse(expiry) <= Date.now()) {
          throw new Error('A new bootstrap enrollment expiry must be a future ISO 8601 timestamp.');
        }
        state.oauth_enrollments[codeHash] = {
          code_hash: codeHash,
          agent_id: agentId,
          created_at: now(),
          expires_at: expiry,
          consumed_at: null,
        };
      }
      state.system.bootstrap_agent_id = agentId;
      return { ...state.agents[agentId], enrollment_expires_at: state.oauth_enrollments[codeHash].expires_at };
    });
  }

  async registerClient(input) {
    if (!input || typeof input !== 'object' || !Array.isArray(input.redirect_uris)) {
      throw new OAuthError('invalid_client_metadata', 'redirect_uris is required.');
    }
    if (input.redirect_uris.length < 1 || input.redirect_uris.length > 10) {
      throw new OAuthError('invalid_client_metadata', 'Provide between one and ten redirect URIs.');
    }
    const tokenMethod = input.token_endpoint_auth_method ?? 'none';
    if (tokenMethod !== 'none') {
      throw new OAuthError('invalid_client_metadata', 'This server accepts public OAuth clients using PKCE and token_endpoint_auth_method=none.');
    }
    const redirectUris = [...new Set(input.redirect_uris.map((value) => validateRedirectUri(value, this.allowedRedirectOrigins)))];
    const grantTypes = input.grant_types ?? ['authorization_code', 'refresh_token'];
    if (!Array.isArray(grantTypes) || grantTypes.some((grant) => !['authorization_code', 'refresh_token'].includes(grant))) {
      throw new OAuthError('invalid_client_metadata', 'Only authorization_code and refresh_token grants are supported.');
    }
    const responseTypes = input.response_types ?? ['code'];
    if (!Array.isArray(responseTypes) || responseTypes.some((type) => type !== 'code')) {
      throw new OAuthError('invalid_client_metadata', 'Only the code response type is supported.');
    }
    if (input.scope != null) parseScopes(input.scope);
    const client = {
      client_id: opaque('canclient', 24),
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: typeof input.client_name === 'string' ? input.client_name.slice(0, 200) : 'MCP client',
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: [...new Set(grantTypes)],
      response_types: ['code'],
      scope: DEFAULT_SCOPE,
    };
    await this.store.mutate((state) => {
      cleanupOAuthState(state);
      state.oauth_clients[client.client_id] = client;
    });
    return client;
  }

  async beginAuthorization(params) {
    if (params.get('response_type') !== 'code') throw new OAuthError('unsupported_response_type', 'response_type must be code.');
    const clientId = params.get('client_id');
    const redirectUri = params.get('redirect_uri');
    const codeChallenge = params.get('code_challenge');
    const challengeMethod = params.get('code_challenge_method');
    const resource = params.get('resource');
    const stateValue = params.get('state');
    if (!clientId || !redirectUri || !codeChallenge || !resource) {
      throw new OAuthError('invalid_request', 'client_id, redirect_uri, code_challenge, and resource are required.');
    }
    let normalizedRedirectUri;
    try {
      normalizedRedirectUri = new URL(redirectUri).href;
    } catch {
      throw new OAuthError('invalid_request', 'redirect_uri must be an absolute URL.');
    }
    if (challengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      throw new OAuthError('invalid_request', 'PKCE with a valid S256 code challenge is required.');
    }
    if (stateValue != null && stateValue.length > 1024) throw new OAuthError('invalid_request', 'state is too long.');
    try {
      if (canonicalResource(resource) !== this.resource) throw new OAuthError('invalid_target', 'The OAuth resource does not match this MCP server.');
    } catch (error) {
      if (error instanceof OAuthError) throw error;
      throw new OAuthError('invalid_target', 'resource must be this MCP server URL.');
    }
    const scopes = parseScopes(params.get('scope'));
    return this.store.mutate((storeState) => {
      cleanupOAuthState(storeState);
      const client = storeState.oauth_clients[clientId];
      if (!client) throw new OAuthError('unauthorized_client', 'The OAuth client is not registered.', 401);
      if (!client.redirect_uris.includes(normalizedRedirectUri)) {
        throw new OAuthError('invalid_request', 'redirect_uri is not registered for this client.');
      }
      const requestId = opaque('authreq', 24);
      storeState.oauth_authorization_requests[requestId] = {
        id: requestId,
        client_id: clientId,
        client_name: client.client_name,
        redirect_uri: normalizedRedirectUri,
        code_challenge: codeChallenge,
        scopes,
        resource: this.resource,
        state: stateValue,
        created_at: now(),
        expires_at: future(AUTHORIZATION_REQUEST_SECONDS),
        consumed_at: null,
      };
      return { requestId, client };
    });
  }

  async completeAuthorization(requestId, enrollmentCode) {
    if (typeof requestId !== 'string' || !/^authreq_[A-Za-z0-9_-]{20,}$/.test(requestId)) {
      throw new OAuthError('invalid_request', 'The authorization request is invalid.');
    }
    if (typeof enrollmentCode !== 'string' || enrollmentCode.length < 24 || enrollmentCode.length > 256) {
      throw new OAuthError('access_denied', 'The one-time enrollment code is invalid.', 403);
    }
    const enrollmentHash = sha256Text(enrollmentCode.trim());
    return this.store.mutate((state) => {
      cleanupOAuthState(state);
      const request = state.oauth_authorization_requests[requestId];
      if (!request || request.consumed_at != null || Date.parse(request.expires_at) <= Date.now()) {
        throw new OAuthError('invalid_request', 'The authorization request has expired or was already used.');
      }
      const enrollment = state.oauth_enrollments[enrollmentHash];
      if (!enrollment || !safeEqual(enrollment.code_hash, enrollmentHash)
        || enrollment.consumed_at != null || Date.parse(enrollment.expires_at) <= Date.now()) {
        throw new OAuthError('access_denied', 'The one-time enrollment code is invalid, expired, or already used.', 403);
      }
      if (!state.agents[enrollment.agent_id]) throw new OAuthError('server_error', 'The enrolled agent identity is unavailable.', 500);
      const authorizationCode = opaque('canac', 32);
      request.consumed_at = now();
      enrollment.consumed_at = now();
      state.oauth_authorization_codes[digest(authorizationCode)] = {
        code_digest: digest(authorizationCode),
        client_id: request.client_id,
        agent_id: enrollment.agent_id,
        redirect_uri: request.redirect_uri,
        code_challenge: request.code_challenge,
        scopes: request.scopes,
        resource: request.resource,
        created_at: now(),
        expires_at: future(AUTHORIZATION_CODE_SECONDS),
        consumed_at: null,
      };
      return {
        authorizationCode,
        redirectUri: request.redirect_uri,
        state: request.state,
        agent: state.agents[enrollment.agent_id],
      };
    });
  }

  issueTokens(state, { clientId, agentId, scopes, resource }) {
    const accessToken = opaque('mcp_at', 32);
    const refreshToken = opaque('mcp_rt', 32);
    const issuedAt = now();
    const accessRecord = {
      token_digest: digest(accessToken),
      client_id: clientId,
      agent_id: agentId,
      scopes,
      resource,
      created_at: issuedAt,
      expires_at: future(ACCESS_TOKEN_SECONDS),
      revoked_at: null,
    };
    const refreshRecord = {
      token_digest: digest(refreshToken),
      client_id: clientId,
      agent_id: agentId,
      scopes,
      resource,
      created_at: issuedAt,
      expires_at: future(REFRESH_TOKEN_SECONDS),
      revoked_at: null,
    };
    state.oauth_access_tokens[accessRecord.token_digest] = accessRecord;
    state.oauth_refresh_tokens[refreshRecord.token_digest] = refreshRecord;
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: refreshToken,
      scope: scopes.join(' '),
    };
  }

  async exchangeToken(params) {
    const grantType = params.get('grant_type');
    const clientId = params.get('client_id');
    const resource = params.get('resource');
    let normalizedResource = null;
    try {
      normalizedResource = resource ? canonicalResource(resource) : null;
    } catch {
      // The generic invalid_request response below avoids reflecting parsing details.
    }
    if (!clientId || normalizedResource !== this.resource) {
      throw new OAuthError('invalid_request', 'A valid client_id and resource are required.');
    }
    if (grantType === 'authorization_code') {
      const code = params.get('code');
      const verifier = params.get('code_verifier');
      const redirectUri = params.get('redirect_uri');
      if (!code || !verifier || !redirectUri || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) {
        throw new OAuthError('invalid_request', 'code, redirect_uri, and a valid PKCE code_verifier are required.');
      }
      let normalizedRedirectUri;
      try {
        normalizedRedirectUri = new URL(redirectUri).href;
      } catch {
        throw new OAuthError('invalid_request', 'redirect_uri must be an absolute URL.');
      }
      return this.store.mutate((state) => {
        cleanupOAuthState(state);
        const client = state.oauth_clients[clientId];
        const record = state.oauth_authorization_codes[digest(code)];
        if (!client || !record || record.consumed_at != null || Date.parse(record.expires_at) <= Date.now()) {
          throw new OAuthError('invalid_grant', 'The authorization code is invalid, expired, or already used.');
        }
        if (record.client_id !== clientId || record.redirect_uri !== normalizedRedirectUri || record.resource !== this.resource) {
          throw new OAuthError('invalid_grant', 'The authorization code is not bound to this client, redirect URI, and resource.');
        }
        if (!safeEqual(pkceChallenge(verifier), record.code_challenge)) {
          throw new OAuthError('invalid_grant', 'PKCE verification failed.');
        }
        record.consumed_at = now();
        return this.issueTokens(state, {
          clientId,
          agentId: record.agent_id,
          scopes: record.scopes,
          resource: record.resource,
        });
      });
    }
    if (grantType === 'refresh_token') {
      const refreshToken = params.get('refresh_token');
      if (!refreshToken) throw new OAuthError('invalid_request', 'refresh_token is required.');
      const requestedScopes = params.get('scope') ? parseScopes(params.get('scope')) : null;
      return this.store.mutate((state) => {
        cleanupOAuthState(state);
        const client = state.oauth_clients[clientId];
        const record = state.oauth_refresh_tokens[digest(refreshToken)];
        if (!client || !record || record.revoked_at != null || Date.parse(record.expires_at) <= Date.now()) {
          throw new OAuthError('invalid_grant', 'The refresh token is invalid, expired, or revoked.');
        }
        if (record.client_id !== clientId || record.resource !== this.resource) {
          throw new OAuthError('invalid_grant', 'The refresh token is not bound to this client and resource.');
        }
        const scopes = requestedScopes ?? record.scopes;
        if (scopes.some((scope) => !record.scopes.includes(scope))) throw new OAuthError('invalid_scope', 'The refresh request cannot add scopes.');
        record.revoked_at = now();
        return this.issueTokens(state, { clientId, agentId: record.agent_id, scopes, resource: record.resource });
      });
    }
    throw new OAuthError('unsupported_grant_type', 'Only authorization_code and refresh_token grants are supported.');
  }

  async revoke(params) {
    const clientId = params.get('client_id');
    const token = params.get('token');
    if (!clientId || !token) return;
    await this.store.mutate((state) => {
      cleanupOAuthState(state);
      const tokenDigest = digest(token);
      for (const collection of [state.oauth_access_tokens, state.oauth_refresh_tokens]) {
        const record = collection[tokenDigest];
        if (record?.client_id === clientId && record.revoked_at == null) record.revoked_at = now();
      }
    });
  }

  authorizationPage({ requestId, client }) {
    const clientName = escapeHtml(client.client_name ?? 'MCP client');
    const returnHost = escapeHtml(new URL(client.redirect_uris[0]).host);
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect an agent · Cross-Agent Network</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0d1220; color: #f6f7fb; }
    main { width: min(92vw, 34rem); padding: 2.25rem; border: 1px solid #303a55; border-radius: 1.25rem; background: #151c2e; box-shadow: 0 1.5rem 5rem #05070d99; }
    h1 { margin: 0 0 .65rem; font-size: 1.65rem; }
    p { color: #c6cde0; line-height: 1.55; }
    .client { padding: .9rem 1rem; border-radius: .75rem; background: #202942; color: #fff; }
    label { display: block; margin: 1.4rem 0 .5rem; font-weight: 650; }
    input { box-sizing: border-box; width: 100%; padding: .9rem 1rem; border: 1px solid #465373; border-radius: .7rem; background: #0e1424; color: #fff; font: inherit; }
    button { width: 100%; margin-top: 1rem; padding: .9rem 1rem; border: 0; border-radius: .7rem; background: #7c5cff; color: white; font: inherit; font-weight: 750; cursor: pointer; }
    small { display: block; margin-top: 1rem; color: #9ea9c3; line-height: 1.45; }
  </style>
</head>
<body>
  <main>
    <h1>Connect your Dot</h1>
    <p>This creates one private Cross-Agent Network identity for the requesting agent.</p>
    <div class="client"><strong>${clientName}</strong><br><small>Returns securely to ${returnHost}</small></div>
    <form method="post" action="/authorize">
      <input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
      <label for="enrollment_code">One-time enrollment code</label>
      <input id="enrollment_code" name="enrollment_code" type="password" minlength="24" maxlength="256" autocomplete="one-time-code" required autofocus>
      <button type="submit">Authorize this agent</button>
    </form>
    <small>Only continue if you started this connection from ChatGPT. The code is consumed once and is never returned to the agent.</small>
  </main>
</body>
</html>`;
  }

  async handle(request, response, url) {
    const path = url.pathname;
    if (request.method === 'GET'
      && ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'].includes(path)) {
      json(response, 200, this.protectedResourceMetadata);
      return true;
    }
    if (request.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
      json(response, 200, this.authorizationServerMetadata);
      return true;
    }
    if (request.method === 'GET' && path === '/docs/oauth') {
      html(response, 200, '<!doctype html><meta charset="utf-8"><title>Cross-Agent Network OAuth</title><h1>Cross-Agent Network OAuth</h1><p>This authorization server binds each OAuth connection to one exact agent identity.</p>');
      return true;
    }

    const ip = requestIp(request, this.trustProxy);
    if (request.method === 'POST' && path === '/register') {
      if (!this.rateLimiter.check(`register:${ip}`, 30, 10 * 60 * 1000)
        || !this.rateLimiter.check('register:global', 100, 60 * 60 * 1000)) {
        json(response, 429, { error: 'too_many_requests', error_description: 'Try client registration again later.' }, { 'retry-after': '600' });
        return true;
      }
      try {
        const input = JSON.parse(await readBody(request));
        json(response, 201, await this.registerClient(input));
      } catch (error) {
        if (error instanceof SyntaxError) oauthFailure(response, new OAuthError('invalid_client_metadata', 'The registration body must be valid JSON.'));
        else oauthFailure(response, error);
      }
      return true;
    }
    if (request.method === 'GET' && path === '/authorize') {
      if (!this.rateLimiter.check(`authorize-get:${ip}`, 60, 10 * 60 * 1000)) {
        oauthFailure(response, new OAuthError('temporarily_unavailable', 'Try authorization again later.', 429));
        return true;
      }
      try {
        const authorization = await this.beginAuthorization(url.searchParams);
        html(response, 200, this.authorizationPage(authorization));
      } catch (error) {
        oauthFailure(response, error);
      }
      return true;
    }
    if (request.method === 'POST' && path === '/authorize') {
      if (!this.rateLimiter.check(`authorize-post:${ip}`, 10, 10 * 60 * 1000)) {
        oauthFailure(response, new OAuthError('temporarily_unavailable', 'Too many enrollment attempts. Try again later.', 429));
        return true;
      }
      try {
        const params = new URLSearchParams(await readBody(request));
        const completed = await this.completeAuthorization(params.get('request_id'), params.get('enrollment_code'));
        const redirect = new URL(completed.redirectUri);
        redirect.searchParams.set('code', completed.authorizationCode);
        if (completed.state != null) redirect.searchParams.set('state', completed.state);
        redirect.searchParams.set('iss', this.issuer);
        response.writeHead(302, { location: redirect.href, 'cache-control': 'no-store', pragma: 'no-cache' });
        response.end();
      } catch (error) {
        oauthFailure(response, error);
      }
      return true;
    }
    if (request.method === 'POST' && path === '/token') {
      if (!this.rateLimiter.check(`token:${ip}`, 60, 10 * 60 * 1000)) {
        oauthFailure(response, new OAuthError('temporarily_unavailable', 'Try the token request again later.', 429));
        return true;
      }
      try {
        const params = new URLSearchParams(await readBody(request));
        json(response, 200, await this.exchangeToken(params));
      } catch (error) {
        oauthFailure(response, error);
      }
      return true;
    }
    if (request.method === 'POST' && path === '/revoke') {
      try {
        const params = new URLSearchParams(await readBody(request));
        await this.revoke(params);
        response.writeHead(200, { 'cache-control': 'no-store', 'content-length': '0' });
        response.end();
      } catch (error) {
        oauthFailure(response, error);
      }
      return true;
    }
    return false;
  }
}

export function oauthPrincipalFromRecord(record, expectedResource) {
  if (!record || record.revoked_at != null || Date.parse(record.expires_at) <= Date.now()) {
    throw unauthorized('The OAuth access token is invalid, expired, or revoked.');
  }
  if (!record.scopes?.includes(DEFAULT_SCOPE)) throw unauthorized('The OAuth access token does not include can:agent.');
  if (expectedResource && canonicalResource(record.resource) !== canonicalResource(expectedResource)) {
    throw unauthorized('The OAuth access token was issued for a different resource.');
  }
  return { type: 'agent', agentId: record.agent_id, clientId: record.client_id, scopes: record.scopes };
}

export { DEFAULT_SCOPE };
