import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixture = dirname(fileURLToPath(import.meta.url));
const app = resolve(fixture, '../..');
const require = createRequire(resolve(app, 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
const { default: react } = await import(pathToFileURL(require.resolve('@vitejs/plugin-react')).href);
const playwright = resolve(app, 'e2e/repository-destination/node_modules/playwright-core/index.mjs');
const { chromium } = await import(pathToFileURL(playwright).href);
const { output } = await build({
  root: fixture,
  configFile: false,
  envDir: fixture,
  envPrefix: [],
  define: { 'process.env.NEXT_PUBLIC_API_URL': 'window.location.origin' },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: [
      { find: '@/lib/api/tasks', replacement: resolve(fixture, 'tasks.mjs') },
      { find: '@', replacement: app },
    ],
  },
  build: { write: false, reportCompressedSize: false },
});
const assets = new Map(output.map((asset) => [`/${asset.fileName}`, asset]));
const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1');
  const file = assets.get(url.pathname === '/' ? '/index.html' : url.pathname);
  if (!file) {
    response.writeHead(404).end();
    return;
  }
  const html = file.fileName.endsWith('.html');
  response.writeHead(200, { 'content-type': html ? 'text/html; charset=utf-8' : 'text/javascript; charset=utf-8' });
  response.end(file.type === 'chunk' ? file.code : file.source);
});
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const profile = await mkdtemp(resolve(tmpdir(), 'muneral-session-browser-'));
let child;
let browser;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.ok(process.env.CHROME_PATH, 'CHROME_PATH is required');
  child = spawn(process.env.CHROME_PATH, [
    '--headless=new', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
    `--user-data-dir=${profile}`, '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--no-first-run', 'about:blank',
  ], { stdio: 'ignore' });
  const browserExit = once(child, 'exit');
  browserExit.catch(() => {});
  let port;
  for (let i = 0; i < 100; i++) {
    try {
      const [line] = (await readFile(resolve(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
      if (/^\d+$/.test(line)) { port = Number(line); break; }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await pause(50);
  }
  assert.ok(port, 'Chromium did not expose a loopback debugging port');
  // The default Playwright focus emulation makes every tab appear foregrounded.
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { noDefaults: true });
  const context = browser.contexts()[0];
  const page = context.pages()[0];
  page.on('pageerror', (error) => console.error('Browser fixture error:', error.message));
  let token = 1;
  let expiry = 100_000;
  let now = 0;
  let reads = 0;
  let taskReads = 0;
  const sockets = new Map();
  const attempts = [];
  await page.clock.install({ time: new Date('2026-01-01T00:00:00.000Z') });
  await page.addInitScript(() => {
    window.fixtureVisibility = [];
    document.addEventListener('visibilitychange', (event) => {
      window.fixtureVisibility.push([document.visibilityState, event.isTrusted]);
    });
  });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== 'GET') return route.abort();
    if (url.pathname === '/api/auth/session') {
      reads++;
      if (expiry - now <= 60_000) {
        token++;
        expiry = now + 300_000;
      }
      return route.fulfill({ json: {
        accessToken: `fixture-access-${token}`, loginSessionId: 'fixture-login',
        user: { name: 'Fixture' }, expires: '2026-01-02T00:00:00.000Z',
      } });
    }
    if (url.pathname === '/fixture/tasks') {
      taskReads++;
      return route.fulfill({ json: { data: [] } });
    }
    return route.continue();
  });
  const projectRooms = [];
  await page.routeWebSocket(/\/(?:ws|socket\.io)\//, (socket) => {
    const url = new URL(socket.url());
    assert.equal(url.host, new URL(origin).host);
    const namespace = url.pathname === '/ws/' ? '' : '/kanban,';
    const connectPrefix = `40${namespace}`;
    const eventPrefix = `42${namespace}`;
    let generation;
    socket.onMessage((frame) => {
      if (typeof frame !== 'string') return;
      if (frame.startsWith(connectPrefix)) {
        const supplied = JSON.parse(frame.slice(connectPrefix.length)).token;
        attempts.push(supplied);
        if (supplied !== `fixture-access-${token}` || now >= expiry) {
          socket.send(`44${namespace}{"message":"session unavailable"}`);
          return;
        }
        generation = token;
        socket.send(`${connectPrefix}{"sid":"connection-${generation}"}`);
        // Recognize the baseline transport so its idle assertion can run against real Chromium.
        if (!namespace) sockets.set(generation, { socket, eventPrefix });
      }
      if (frame.startsWith(eventPrefix)) {
        const [event, data] = JSON.parse(frame.slice(eventPrefix.length));
        if (event === 'join:project' && data.projectId === 'fixture-project' && generation) {
          projectRooms.push(generation);
          sockets.set(generation, { socket, eventPrefix });
        }
      }
    });
    socket.send('0{"sid":"fixture","upgrades":[],"pingInterval":120000,"pingTimeout":20000,"maxPayload":1000000}');
  });
  async function waitFor(predicate, label) {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await pause(50);
    }
    assert.fail(`${label} (sessionReads=${reads}, socketAttempts=${attempts.length}, projectJoins=${projectRooms.length})`);
  }
  async function advance(ms) {
    now += ms;
    await page.clock.fastForward(ms);
  }
  async function activityOnSocket(generation) {
    const before = taskReads;
    const { socket, eventPrefix } = sockets.get(generation);
    socket.send(`${eventPrefix}["task:updated",{"taskId":"fixture"}]`);
    await waitFor(() => taskReads > before, 'Kanban did not read tasks after socket activity');
  }

  await page.goto(origin);
  await waitFor(() => sockets.has(1), 'Initial Kanban socket did not connect');
  await activityOnSocket(1);

  await advance(60_000);
  await waitFor(() => sockets.has(2), 'Idle Kanban session did not renew before access expiry');
  await activityOnSocket(2);
  console.log('PASS idle session renewed and Kanban accepted activity on the new socket');

  const otherTab = await context.newPage();
  await otherTab.bringToFront();
  await page.waitForFunction(() => document.visibilityState === 'hidden', { }, { timeout: 5_000 });
  await sockets.get(2).socket.close();
  // Move only the issuer's clock while the tab is in the background. No browser poll is advanced.
  now = expiry + 1;
  const before = reads;
  await page.bringToFront();
  await page.waitForFunction(() => document.visibilityState === 'visible', { }, { timeout: 5_000 });
  await waitFor(() => reads > before && sockets.has(3), 'Visible Kanban session did not recover');
  await activityOnSocket(3);
  assert.deepEqual([...new Set(attempts)], ['fixture-access-1', 'fixture-access-2', 'fixture-access-3']);
  assert.deepEqual(projectRooms, [1, 2, 3]);
  const visibility = await page.evaluate(() => window.fixtureVisibility.slice(-2));
  assert.deepEqual(visibility, [['hidden', true], ['visible', true]]);
  console.log('PASS native visibility event renewed the session and restored Kanban project activity');
} finally {
  await browser?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
  await new Promise((done) => server.close(done));
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
