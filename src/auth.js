import { unauthorized } from './errors.js';
import { oauthPrincipalFromRecord } from './oauth.js';
import { digest } from './store.js';

export async function principalFrom(request, store, options = {}) {
  const authorization = request.headers.authorization;
  const allowDevelopmentCredentials = options.allowDevelopmentCredentials
    ?? process.env.NODE_ENV !== 'production';
  if (authorization?.startsWith('Bearer mcp_at_')) {
    const accessToken = authorization.slice('Bearer '.length);
    if (!/^mcp_at_[a-zA-Z0-9_-]{40,100}$/.test(accessToken)) throw unauthorized();
    const record = await store.read((state) => state.oauth_access_tokens[digest(accessToken)]);
    return oauthPrincipalFromRecord(record, options.expectedResource);
  }
  if (allowDevelopmentCredentials && authorization?.startsWith('Bearer dev_owner_')) {
    const ownerId = authorization.slice('Bearer dev_'.length);
    if (!/^owner_[a-zA-Z0-9_-]{1,100}$/.test(ownerId)) throw unauthorized();
    return { type: 'owner', ownerId };
  }
  if (allowDevelopmentCredentials
    && (authorization?.startsWith('Bearer can_') || authorization?.startsWith('Bearer aht_'))) {
    const accessToken = authorization.slice('Bearer '.length);
    if (!/^(?:can|aht)_[a-zA-Z0-9_-]{40,100}$/.test(accessToken)) throw unauthorized();
    const credential = await store.read((state) => state.agent_credentials[digest(accessToken)]);
    if (!credential || credential.revoked_at != null) throw unauthorized('The agent credential is invalid or revoked.');
    return { type: 'agent', agentId: credential.agent_id };
  }
  throw unauthorized();
}

export function ownerIdFrom(principal) {
  if (principal?.type !== 'owner') throw unauthorized('An owner credential is required for this control-plane operation.');
  return principal.ownerId;
}

export function agentIdFrom(principal) {
  if (principal?.type !== 'agent') throw unauthorized('An agent credential is required for this data-plane operation.');
  return principal.agentId;
}
