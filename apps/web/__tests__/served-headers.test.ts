// @vitest-environment node
// The headers the running server sends. Header rules in next.config.ts replace what a route
// handler sets, so a test of the handler alone cannot see them. This starts the built application
// (`next start`); CI builds before it runs this suite. Without a build the tests are skipped, except
// in CI, where a missing build is a failure.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import nextConfig, { buildContentSecurityPolicy, resolveApiConnectOrigins, resolveOidcFormActionOrigin } from '../next.config';

const WEB = resolve(__dirname, '..');
const built = existsSync(resolve(WEB, '.next', 'BUILD_ID'));
const required = process.env.CI === 'true';

function extractCspDirective(csp: string, name: string): string | undefined {
  return csp
    .split(';')
    .map((part) => part.trim())
    .find((part) => part === name || part.startsWith(`${name} `));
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
      if (server.exitCode !== null) throw new Error(`next start exited:\n${output}`);
      if (await fetch(`${origin}/login`).then(() => true, () => false)) return;
      if (Date.now() > deadline) throw new Error(`next start did not answer:\n${output}`);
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

  it('keeps the general referrer policy and strict security headers on pages', async () => {
    const response = await fetch(`${origin}/login`);
    expect(response.status).toBe(200);
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(extractCspDirective(csp, 'form-action')).toBe(
      "form-action 'self' https://auth.arcanada.ai",
    );
    expect(extractCspDirective(csp, 'connect-src')).toBe(
      "connect-src 'self' https://api.muneral.com wss://api.muneral.com https://auth.arcanada.ai",
    );
  });
});

describe('next.config.ts security header policy (MUN-0006 D-08)', () => {
  it('includes HSTS and CSP permitting Auth Arcana OIDC logout form redirect', async () => {
    const rules = await nextConfig.headers?.();
    const globalRule = rules?.find((rule) => rule.source === '/(.*)');
    const byKey = new Map((globalRule?.headers ?? []).map((h) => [h.key.toLowerCase(), h.value]));
    expect(byKey.get('strict-transport-security')).toBe('max-age=31536000; includeSubDomains');
    const csp = byKey.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("form-action 'self' https://auth.arcanada.ai");
  });

  it('derives a valid OIDC origin or falls back safely to https://auth.arcanada.ai', () => {
    expect(resolveOidcFormActionOrigin(undefined)).toBe('https://auth.arcanada.ai');
    expect(resolveOidcFormActionOrigin('https://auth.example.test/oidc')).toBe('https://auth.example.test');
    expect(resolveOidcFormActionOrigin('http://127.0.0.1:4100/oidc')).toBe('http://127.0.0.1:4100');
    expect(resolveOidcFormActionOrigin('javascript:alert(1)')).toBe('https://auth.arcanada.ai');
    expect(buildContentSecurityPolicy('https://auth.example.test/oidc')).toContain(
      "form-action 'self' https://auth.example.test",
    );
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
    const strictCsp = buildContentSecurityPolicy(undefined, undefined);
    expect(extractCspDirective(strictCsp, 'connect-src')).toBe(
      "connect-src 'self' https://api.muneral.com wss://api.muneral.com https://auth.arcanada.ai",
    );
    expect(extractCspDirective(strictCsp, 'form-action')).toBe(
      "form-action 'self' https://auth.arcanada.ai",
    );
    // Userinfo stripping: only scheme + host (+ port) origin is emitted, never user@ or paths.
    expect(resolveApiConnectOrigins('https://user@host.example.test/path')).toEqual([
      'https://host.example.test',
      'wss://host.example.test',
    ]);
    expect(resolveApiConnectOrigins('https://user:secret@api.example.test:8443/v1')).toEqual([
      'https://api.example.test:8443',
      'wss://api.example.test:8443',
    ]);
    expect(resolveOidcFormActionOrigin('https://user@auth.example.test/oidc')).toBe(
      'https://auth.example.test',
    );
    // Uppercase scheme/host normalizes identically to lowercase.
    expect(resolveApiConnectOrigins('HTTPS://API.MUNERAL.COM/V1')).toEqual(
      resolveApiConnectOrigins('https://api.muneral.com/v1'),
    );
    expect(resolveOidcFormActionOrigin('HTTPS://AUTH.ARCANADA.AI/OIDC')).toBe(
      resolveOidcFormActionOrigin('https://auth.arcanada.ai/oidc'),
    );
    // Non-loopback plain HTTP falls back safely; IPv6 loopback and custom HTTPS port are preserved.
    expect(resolveApiConnectOrigins('http://api.example.test/v1')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('http://[::1]:3500/api')).toEqual([
      'http://[::1]:3500',
      'ws://[::1]:3500',
    ]);
    // Wildcard hostnames must be rejected so a config typo cannot inject a CSP wildcard.
    expect(resolveApiConnectOrigins('https://*.example')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveApiConnectOrigins('https://*.example.com/v1')).toEqual([
      'https://api.muneral.com',
      'wss://api.muneral.com',
    ]);
    expect(resolveOidcFormActionOrigin('https://*.example')).toBe('https://auth.arcanada.ai');
  });
});
