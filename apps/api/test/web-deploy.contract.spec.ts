// Check the web image and deployment descriptors from the current source tree.

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as url from 'node:url';

const repoRoot = join(dirname(url.fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p: string[]) => readFileSync(join(repoRoot, ...p), 'utf8');

const compose = read('docker-compose.prod.yml');
const dockerfile = read('apps', 'web', 'Dockerfile');
const workflow = read('.github', 'workflows', 'ci.yml');

/** One service block: from its key to the next two-space-indented key or comment line. */
const serviceBlock = (name: string): string => {
  const start = compose.indexOf(`\n  ${name}:`);
  expect(start).toBeGreaterThan(-1);
  const rest = compose.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}(#|[a-z])/);
  return next === -1 ? rest : rest.slice(0, next + 1);
};

const webService = serviceBlock('muneral-web');
const apiService = serviceBlock('muneral-api');

/** Service keys declared under `services:` (two-space indented, uncommented). */
const declaredServices = [...compose.matchAll(/^ {2}([a-z][a-z0-9-]*):\s*$/gm)].map((m) => m[1]);

describe('Muneral Web deployment', () => {
  it('publishes the web on loopback 3501 only', () => {
    expect(webService).toMatch(/"127\.0\.0\.1:3501:3501"/);
    expect(webService).not.toMatch(/"(0\.0\.0\.0:)?3501:3501"/);
  });

  it('is in the default set, so the broker default build/up builds and starts it', () => {
    expect(webService).not.toMatch(/^ {4}profiles:/m);
    const unprofiled = declaredServices.filter((s) => !/^ {4}profiles:/m.test(serviceBlock(s)));
    expect(unprofiled).toEqual(['muneral-api', 'muneral-web']);
  });

  it('leaves muneral-api unchanged: no profile, same build, port, env_file and healthcheck', () => {
    expect(apiService).not.toMatch(/profiles:/);
    expect(apiService).toMatch(/image:\s*muneral-api:latest/);
    expect(apiService).toMatch(/dockerfile:\s*apps\/api\/Dockerfile/);
    expect(apiService).toMatch(/MUNERAL_BUILD_SHA:\s*\$\{BUILD_SHA:-\}/);
    expect(apiService).toMatch(/"127\.0\.0\.1:3500:3500"/);
    expect(apiService).toMatch(/env_file:\s*\.env/);
    expect(apiService).toMatch(/restart:\s*unless-stopped/);
    expect(apiService).toMatch(/healthcheck:[\s\S]*http:\/\/127\.0\.0\.1:3500\/health/);
  });

  it('uses only the dedicated optional web runtime file', () => {
    expect(webService).toMatch(/^ {4}env_file:\n {6}- path: \/etc\/muneral\/web-runtime\.env\n {8}required: false\n {4}restart:/m);
    expect(webService).not.toMatch(/^ {4}environment:/m);
    expect(apiService).not.toContain('/etc/muneral/web-runtime.env');
  });

  it('has a restart policy and an HTTP healthcheck on the served port', () => {
    expect(webService).toMatch(/restart:\s*unless-stopped/);
    expect(webService).toMatch(/healthcheck:[\s\S]*http:\/\/127\.0\.0\.1:3501\//);
  });

  it('checks the web login response after the stack is brought up', () => {
    const up = workflow.indexOf('arcanada-compose-broker muneral up');
    const probe = workflow.indexOf('name: Wait for web healthy');
    expect(up).toBeGreaterThan(-1);
    expect(probe).toBeGreaterThan(up);
    const step = workflow.slice(probe).split('\n\n', 1)[0];
    expect(step).toContain('http://127.0.0.1:3501/login');
    expect(step).toContain('[ "$status" = 200 ]');
    expect(step).toMatch(/\bexit 1\b/);
  });

  it('builds from the web Dockerfile with the public API origin (client appends /api/v1 itself)', () => {
    expect(webService).toMatch(/dockerfile:\s*apps\/web\/Dockerfile/);
    expect(webService).toMatch(/NEXT_PUBLIC_API_URL:\s*https:\/\/api\.muneral\.com\s*$/m);
    expect(dockerfile).toMatch(/^ARG NEXT_PUBLIC_API_URL=https:\/\/api\.muneral\.com$/m);
  });

  it('pins the base image by digest and starts next on 3501 as a non-root user', () => {
    const baseImage = 'node:26.13.1-alpine@sha256:6bd9ab43c0ec0190ca7b2d193906cb8b7edf6e7f4afa43ddeccd6452710bffb5';
    expect(dockerfile).toContain(`FROM ${baseImage} AS builder`);
    expect(dockerfile).toContain(`FROM ${baseImage} AS production`);
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toMatch(/CMD \["node_modules\/\.bin\/next", "start", "-p", "3501"\]/);
  });

  it('does not depend on the checkout umask: every production-stage COPY sets ownership to node', () => {
    const production = dockerfile.slice(dockerfile.indexOf('AS production'));
    const copies = production.split('\n').filter((l) => /^COPY\b/.test(l));
    expect(copies.length).toBeGreaterThan(0);
    for (const line of copies) {
      expect(line).toMatch(/--chown=node:node\b|--chmod=/);
    }
  });
});
