const DEFAULT_OIDC_ORIGIN = 'https://auth.arcanada.ai';
const DEFAULT_API_ORIGIN = 'https://api.muneral.com';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const VALID_NONCE_PATTERN = /^[A-Za-z0-9+/_-]+={0,2}$/;

function isAllowedOriginUrl(parsed: URL): boolean {
  if (parsed.hostname.includes('*') || parsed.hostname.toLowerCase().includes('%2a')) {
    return false;
  }
  return (
    parsed.protocol === 'https:' ||
    (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname))
  );
}

export function resolveOidcFormActionOrigin(issuerEnv = process.env.AUTH_ARCANA_ISSUER): string {
  if (!issuerEnv) return DEFAULT_OIDC_ORIGIN;
  try {
    const parsed = new URL(issuerEnv);
    return isAllowedOriginUrl(parsed) ? parsed.origin : DEFAULT_OIDC_ORIGIN;
  } catch {
    return DEFAULT_OIDC_ORIGIN;
  }
}

export function resolveApiConnectOrigins(apiUrlEnv = process.env.NEXT_PUBLIC_API_URL): string[] {
  const candidate = apiUrlEnv || DEFAULT_API_ORIGIN;
  try {
    const parsed = new URL(candidate);
    const httpOrigin = isAllowedOriginUrl(parsed) ? parsed.origin : DEFAULT_API_ORIGIN;
    const wsOrigin = httpOrigin.startsWith('https://')
      ? httpOrigin.replace(/^https:\/\//, 'wss://')
      : httpOrigin.replace(/^http:\/\//, 'ws://');
    return [httpOrigin, wsOrigin];
  } catch {
    return [DEFAULT_API_ORIGIN, DEFAULT_API_ORIGIN.replace(/^https:\/\//, 'wss://')];
  }
}

/** Generate a 128-bit cryptographic base64 nonce compatible with Next.js App Router CSP. */
export function generateCspNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export interface BuildCspOptions {
  nonce?: string;
  allowUnsafeEval?: boolean;
}

/**
 * Build a strict Content-Security-Policy header (MUN-0006 Wave 4 / DEVIL #18040 item 3):
 * - script-src drops 'unsafe-inline' in favor of per-request 'nonce-<val>' 'strict-dynamic'
 *   (fail-closed to 'self' if nonce is absent/malformed; 'unsafe-eval' only in dev).
 * - img-src narrows from 'self' data: https: to 'self' data: (zero external image hosts used).
 * - style-src retains 'self' 'unsafe-inline' for Tailwind/Radix/DnD Kit inline transform styles.
 */
export function buildContentSecurityPolicy(
  issuerEnv = process.env.AUTH_ARCANA_ISSUER,
  apiUrlEnv = process.env.NEXT_PUBLIC_API_URL,
  options: BuildCspOptions = {},
): string {
  const oidcOrigin = resolveOidcFormActionOrigin(issuerEnv);
  const apiConnectOrigins = resolveApiConnectOrigins(apiUrlEnv);
  const connectSources = Array.from(new Set(["'self'", ...apiConnectOrigins, oidcOrigin])).join(' ');

  const scriptParts = ["'self'"];
  if (typeof options.nonce === 'string' && VALID_NONCE_PATTERN.test(options.nonce)) {
    scriptParts.push(`'nonce-${options.nonce}'`, "'strict-dynamic'");
  }
  if (options.allowUnsafeEval === true) {
    scriptParts.push("'unsafe-eval'");
  }

  return [
    "default-src 'self'",
    `script-src ${scriptParts.join(' ')}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSources}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    `form-action 'self' ${oidcOrigin}`,
  ].join('; ');
}
