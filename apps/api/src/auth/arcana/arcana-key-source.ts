import { Logger } from '@nestjs/common';
import { createLocalJWKSet, createRemoteJWKSet, customFetch, type JWTVerifyGetKey } from 'jose';
import { ARCANA_JWKS_URL } from './arcana-token.verifier.js';

/** DI token. `null` means the Auth Arcana path is off. */
export const ARCANA_KEY_SOURCE = Symbol('ARCANA_KEY_SOURCE');

/** The one switch. Only the exact value `true` turns the Auth Arcana path on. */
export const ARCANA_SWITCH = 'AUTH_ARCANA_ENABLED';
const JWKS_COOLDOWN_MS = 30_000;

/**
 * Never throws: the API must boot with no new variable, and a mistyped one must not stop it.
 * Creating the remote key set makes no network call; keys are fetched on the first token.
 */
export function arcanaKeySourceFromEnv(
  env: Record<string, string | undefined>,
  logger: Pick<Logger, 'warn'> = new Logger('ArcanaAuth'),
): JWTVerifyGetKey | null {
  const value = env[ARCANA_SWITCH];
  if (value === 'true') {
    let retryAfter = 0;
    return createRemoteJWKSet(new URL(ARCANA_JWKS_URL), {
      timeoutDuration: 5_000,
      cooldownDuration: JWKS_COOLDOWN_MS,
      cacheMaxAge: 600_000,
      // Apply failure backoff to network refreshes only. Cached keys can still be selected.
      [customFetch]: async (url, options) => {
        if (Date.now() < retryAfter) throw new Error('JWKS refresh is cooling down');
        try {
          const response = await fetch(url, { ...options, redirect: 'error' });
          if (response.status !== 200) throw new Error('Unexpected JWKS response status');
          createLocalJWKSet(await response.clone().json());
          retryAfter = 0;
          return response;
        } catch (error) {
          retryAfter = Date.now() + JWKS_COOLDOWN_MS;
          throw error;
        }
      },
    });
  }
  if (value !== undefined && value !== '' && value !== 'false') {
    // The variable name only, never its value.
    logger.warn(`${ARCANA_SWITCH} is neither "true" nor "false": the Auth Arcana path stays off`);
  }
  return null;
}
