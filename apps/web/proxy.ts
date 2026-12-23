import { NextResponse, type NextRequest } from 'next/server';
import { buildContentSecurityPolicy, generateCspNonce } from './lib/security/csp';

export function proxy(request: NextRequest) {
  const nonce = generateCspNonce();
  const csp = buildContentSecurityPolicy(
    process.env.AUTH_ARCANA_ISSUER,
    process.env.NEXT_PUBLIC_API_URL,
    {
      nonce,
      allowUnsafeEval: process.env.NODE_ENV === 'development',
    },
  );

  // Forward both Content-Security-Policy and x-nonce on the request so Next.js App Router's
  // getScriptNonceFromHeaders() automatically stamps nonce="..." onto all SSR hydration scripts.
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('content-security-policy', csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  matcher: ['/((?!_next/static/|_next/image$).*)'],
};
