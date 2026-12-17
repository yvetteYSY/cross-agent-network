import { randomBytes } from 'node:crypto';
import { sha256Text } from '../src/oauth.js';

const code = `enroll_${randomBytes(32).toString('base64url')}`;
const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

console.log(JSON.stringify({
  enrollment_code: code,
  environment: {
    CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_CODE_SHA256: sha256Text(code),
    CROSS_AGENT_NETWORK_BOOTSTRAP_ENROLLMENT_EXPIRES_AT: expiresAt,
  },
  warning: 'Store the hash and expiry on the server. Give the plaintext code only to the intended agent owner; it is consumed once.',
}, null, 2));
