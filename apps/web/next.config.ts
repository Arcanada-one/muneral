import type { NextConfig } from 'next';

const DEFAULT_OIDC_ORIGIN = 'https://auth.arcanada.ai';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function resolveOidcFormActionOrigin(issuerEnv = process.env.AUTH_ARCANA_ISSUER): string {
  if (!issuerEnv) return DEFAULT_OIDC_ORIGIN;
  try {
    const parsed = new URL(issuerEnv);
    const allowed =
      parsed.protocol === 'https:' ||
      (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname));
    return allowed ? parsed.origin : DEFAULT_OIDC_ORIGIN;
  } catch {
    return DEFAULT_OIDC_ORIGIN;
  }
}

export function buildContentSecurityPolicy(issuerEnv = process.env.AUTH_ARCANA_ISSUER): string {
  const oidcOrigin = resolveOidcFormActionOrigin(issuerEnv);
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https: wss:",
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
