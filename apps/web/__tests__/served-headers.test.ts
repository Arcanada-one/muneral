// @vitest-environment node
// The headers the running server sends. Header rules in next.config.ts replace what a route
// handler sets, so a test of the handler alone cannot see them. This starts the built application
// (`next start`); CI builds before it runs this suite. Without a build the tests are skipped, except
// in CI, where a missing build is a failure.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import nextConfig from '../next.config';
import { proxy } from '../proxy';
import {
  buildContentSecurityPolicy,
  generateCspNonce,
  resolveApiConnectOrigins,
  resolveOidcFormActionOrigin,
} from '../lib/security/csp';

const WEB = resolve(__dirname, '..');
const built = existsSync(resolve(WEB, '.next', 'BUILD_ID'));
const required = process.env.CI === 'true';

function extractCspDirective(csp: string, name: string): string | undefined {
  return csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `));
}

function extractScriptNonce(csp: string): string | null {
  const scriptSrc = extractCspDirective(csp, 'script-src') ?? '';
  const match = scriptSrc.match(/'nonce-([A-Za-z0-9+/_-]+={0,2})'/);
  return match ? match[1] : null;
}

const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer().on('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    });
  });

describe.skipIf(!built && !required)('headers sent by the running server', () => {
  let server: ChildProcess;
  let origin: string;
  let output = '';

  beforeAll(async () => {
    expect(built, 'build the web application before this suite').toBe(true);
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    // Sign-in is off: the logout route then needs no Auth server. Only these variables are passed.
    server = spawn(resolve(WEB, 'node_modules/.bin/next'), ['start', '-H', '127.0.0.1', '-p', String(port)], {
      cwd: WEB,
      env: {
        PATH: process.env.PATH, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
        NEXTAUTH_SECRET: 'synthetic-cookie-secret-for-this-test-only', AUTH_TRUST_HOST: 'true',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout!.on('data', (chunk) => { output += String(chunk); });
    server.stderr!.on('data', (chunk) => { output += String(chunk); });
    const deadline = Date.now() + 45_000;
    for (;;) {
      if (server.exitCode !== null) throw new Error(`next start exited:
${output}`);
      if (await fetch(`${origin}/login`).then(() => true, () => false)) return;
      if (Date.now() > deadline) throw new Error(`next start did not answer:
${output}`);
      await new Promise((wake) => setTimeout(wake, 250));
    }
  }, 60_000);

  afterAll(() => {
    // The whole process group, so that no server is left behind.
    if (server?.pid && server.exitCode === null) process.kill(-server.pid, 'SIGTERM');
  });

  it('sends the logout redirect with no referrer at all', async () => {
    const response = await fetch(`${origin}/api/logout`, { method: 'POST', headers: { origin }, redirect: 'manual' });
    expect(response.status, output).toBe(303);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toContain('no-store');
    // The other protective headers still apply to it.
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('sends per-request CSP nonces without script unsafe-inline, strict img-src, and matching SSR script nonces', async () => {
    const first = await fetch(`${origin}/login`);
    const second = await fetch(`${origin}/login`);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(first.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');

    const csp1 = first.headers.get('content-security-policy') ?? '';
    const csp2 = second.headers.get('content-security-policy') ?? '';
    const nonce1 = extractScriptNonce(csp1);
    const nonce2 = extractScriptNonce(csp2);

    expect(nonce1).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonce2).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonce1).not.toBe(nonce2);

    expect(extractCspDirective(csp1, 'default-src')).toBe("default-src 'self'");
    expect(extractCspDirective(csp1, 'script-src')).toBe(
      `script-src 'self' 'nonce-${nonce1}' 'strict-dynamic'`,
    );
    expect(extractCspDirective(csp1, 'img-src')).toBe("img-src 'self' data:");
    expect(extractCspDirective(csp1, 'frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(extractCspDirective(csp1, 'object-src')).toBe("object-src 'none'");
    expect(extractCspDirective(csp1, 'form-action')).toBe(
      "form-action 'self' https://auth.arcanada.ai",
    );
    expect(extractCspDirective(csp1, 'connect-src')).toBe(
      "connect-src 'self' https://api.muneral.com wss://api.muneral.com https://auth.arcanada.ai",
    );

    // Every inline/hydration <script> tag emitted by Next.js SSR carries the exact per-request nonce.
    const html = await first.text();
    const scriptTags = html.match(/<script\b[^>]*>/gi) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) {
      expect(tag).toContain(`nonce="${nonce1}"`);
    }
  });
});

describe('next.config.ts + proxy.ts security header policy (MUN-0006 Wave 4)', () => {
  it('keeps static non-CSP security headers in next.config.ts without overwriting proxy.ts CSP', async () => {
    const rules = await nextConfig.headers?.();
    const globalRule = rules?.find((rule) => rule.source === '/(.*)');
    const byKey = new Map((globalRule?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));
    expect(byKey.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    expect(byKey.get('x-frame-options')).toBe('DENY');
    expect(byKey.get('x-content-type-options')).toBe('nosniff');
    expect(byKey.has('content-security-policy')).toBe(false);
  });

  it('emits unique per-request nonces in proxy.ts and forwards CSP + x-nonce to SSR request headers', () => {
    const req1 = new NextRequest('https://app.muneral.com/login');
    const req2 = new NextRequest('https://app.muneral.com/login');
    const res1 = proxy(req1);
    const res2 = proxy(req2);

    const csp1 = res1.headers.get('content-security-policy') ?? '';
    const csp2 = res2.headers.get('content-security-policy') ?? '';
    const nonce1 = extractScriptNonce(csp1);
    const nonce2 = extractScriptNonce(csp2);

    expect(nonce1).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonce2).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(nonce1).not.toBe(nonce2);

    // NextResponse.next({ request: { headers } }) exposes forwarded headers via x-middleware-request-*
    expect(res1.headers.get('x-middleware-request-x-nonce')).toBe(nonce1);
    expect(res1.headers.get('x-middleware-request-content-security-policy')).toBe(csp1);

    expect(extractCspDirective(csp1, 'script-src')).toBe(
      `script-src 'self' 'nonce-${nonce1}' 'strict-dynamic'`,
    );
    expect(extractCspDirective(csp1, 'img-src')).toBe("img-src 'self' data:");
    expect(extractCspDirective(csp1, 'connect-src')).toBe(
      "connect-src 'self' https://api.muneral.com wss://api.muneral.com https://auth.arcanada.ai",
    );
    expect(extractCspDirective(csp1, 'form-action')).toBe(
      "form-action 'self' https://auth.arcanada.ai",
    );
  });

  it('builds strict production CSP (fail-closed without valid nonce, dev-only unsafe-eval) and validates origins', () => {
    const nonce = generateCspNonce();
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);

    const prodCsp = buildContentSecurityPolicy(undefined, undefined, { nonce });
    expect(extractCspDirective(prodCsp, 'script-src')).toBe(
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`,
    );
    expect(extractCspDirective(prodCsp, 'img-src')).toBe("img-src 'self' data:");
    expect(extractCspDirective(prodCsp, 'connect-src')).toBe(
      "connect-src 'self' https://api.muneral.com wss://api.muneral.com https://auth.arcanada.ai",
    );
    expect(extractCspDirective(prodCsp, 'form-action')).toBe(
      "form-action 'self' https://auth.arcanada.ai",
    );

    // Fail-closed when nonce is omitted or contains injection characters (never falls back to unsafe-inline).
    expect(
      extractCspDirective(buildContentSecurityPolicy(undefined, undefined), 'script-src'),
    ).toBe("script-src 'self'");
    expect(
      extractCspDirective(
        buildContentSecurityPolicy(undefined, undefined, { nonce: "bad' ; script-src https:" }),
        'script-src',
      ),
    ).toBe("script-src 'self'");

    // Dev mode appends unsafe-eval only when explicitly requested.
    const devCsp = buildContentSecurityPolicy(undefined, undefined, {
      nonce,
      allowUnsafeEval: true,
    });
    expect(extractCspDirective(devCsp, 'script-src')).toBe(
      `script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`,
    );

    // Origin validation (Wave 3 r4 invariants preserved)
    expect(resolveOidcFormActionOrigin(undefined)).toBe('https://auth.arcanada.ai');
    expect(resolveOidcFormActionOrigin('https://auth.example.test/oidc')).toBe('https://auth.example.test');
    expect(resolveOidcFormActionOrigin('http://127.0.0.1:4100/oidc')).toBe('http://127.0.0.1:4100');
    expect(resolveOidcFormActionOrigin('javascript:alert(1)')).toBe('https://auth.arcanada.ai');
    expect(resolveOidcFormActionOrigin('https://user@auth.example.test/oidc')).toBe('https://auth.example.test');
    expect(resolveOidcFormActionOrigin('HTTPS://AUTH.ARCANADA.AI/OIDC')).toBe(
      resolveOidcFormActionOrigin('https://auth.arcanada.ai/oidc'),
    );
    expect(resolveOidcFormActionOrigin('https://*.example')).toBe('https://auth.arcanada.ai');

    expect(resolveApiConnectOrigins(undefined)).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('http://localhost:3500/api/v1')).toEqual([
      'http://localhost:3500',
      'ws://localhost:3500',
    ]);
    expect(resolveApiConnectOrigins('javascript:alert(1)')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('https://user@host.example.test/path')).toEqual([
      'https://host.example.test',
      'wss://host.example.test',
    ]);
    expect(resolveApiConnectOrigins('https://user:secret@api.example.test:8443/v1')).toEqual([
      'https://api.example.test:8443',
      'wss://api.example.test:8443',
    ]);
    expect(resolveApiConnectOrigins('HTTPS://API.MUNERAL.COM/V1')).toEqual(
      resolveApiConnectOrigins('https://api.muneral.com/v1'),
    );
    expect(resolveApiConnectOrigins('http://api.example.test/v1')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('http://[::1]:3500/api')).toEqual([
      'http://[::1]:3500',
      'ws://[::1]:3500',
    ]);
    expect(resolveApiConnectOrigins('https://*.example')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('https://*.example.com/v1')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
  });
});
