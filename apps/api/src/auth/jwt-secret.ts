import { createHmac } from 'node:crypto';

/**
 * The one place the API gets its JWT signing key.
 *
 * There is deliberately NO default: a secret with a public fallback value lets
 * anyone who has read the source forge access tokens. When `JWT_SECRET` is unset
 * or blank the process refuses to start. The message names the variable only,
 * never a value.
 */
export const MIN_JWT_SECRET_LENGTH = 64;

/**
 * Part of the signing key, so a new value here is a new key.
 *
 * Deploying a new value ends every access and refresh token issued before: people have to sign in
 * again. Agent API keys are not signed with it and keep working. Raise the number when tokens that
 * are already issued must stop working, for example after an access rule was corrected or a token
 * leaked. When `JWT_SECRET` itself may be known to somebody, replace the secret: this label is public.
 */
export const JWT_KEY_VERSION = 'muneral-jwt-key:v2';

/**
 * The key that signs and verifies tokens: HMAC-SHA-256 with `JWT_SECRET` as the key and
 * `JWT_KEY_VERSION` as the message, in hex.
 *
 * The length is checked on the secret, before the derivation: the result always has 64 characters
 * and would hide a secret that is too short. The secret is used as it is, spaces included.
 */
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (secret === undefined || secret.trim().length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(
      `JWT_SECRET must be set and contain at least ${MIN_JWT_SECRET_LENGTH} characters: refusing to start without a valid JWT signing secret`,
    );
  }
  return createHmac('sha256', secret).update(JWT_KEY_VERSION).digest('hex');
}
