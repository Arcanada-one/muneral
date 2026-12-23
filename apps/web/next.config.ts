import type { NextConfig } from 'next';

const DEFAULT_OIDC_ORIGIN = 'https://auth.arcanada.ai';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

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

const DEFAULT_API_ORIGIN = 'https://api.muneral.com';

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

export function buildContentSecurityPolicy(
  issuerEnv = process.env.AUTH_ARCANA_ISSUER,
  apiUrlEnv = process.env.NEXT_PUBLIC_API_URL,
): string {
  const oidcOrigin = resolveOidcFormActionOrigin(issuerEnv);
  const apiConnectOrigins = resolveApiConnectOrigins(apiUrlEnv);
  const connectSources = Array.from(new Set(["'self'", ...apiConnectOrigins, oidcOrigin])).join(' ');
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    `connect-src ${connectSources}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    `form-action 'self' ${oidcOrigin}`,
  ].join('; ');
}

const nextConfig: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ['@muneral/types'],
  typedRoutes: false,
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'X-Frame-Options',
            value: 'DENY',
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff',
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin',
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(), geolocation=()',
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains',
          },
          {
            key: 'Content-Security-Policy',
            value: buildContentSecurityPolicy(),
          },
        ],
      },
      {
        // Header rules replace what a route handler sets, and the last matching rule wins. The
        // logout redirect carries the ID token in its address: no referrer at all.
        source: '/api/logout',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ];
  },
};

export default nextConfig;
