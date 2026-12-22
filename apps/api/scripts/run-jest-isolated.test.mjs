import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnoughTestFiles, mergeJestReports, parseListTests } from './jest-list-tests.mjs';
import {
  DEFAULT_EXCLUSIVE_PATTERNS,
  MAX_CONCURRENCY,
  assertEphemeralPostgresUrl,
  buildWorkerEnv,
  executeIsolatedSuite,
  mergeOrderedReports,
  parseArgs,
  partitionTestFiles,
  orderParallelFiles,
  verifyCleanWorkingTreeDelta,
  withDatabaseName,
} from './run-jest-isolated.mjs';

const files = ['/repo/apps/api/src/a.spec.ts', '/repo/apps/api/test/b.spec.ts'];

test('plain listTests output: one path per line', () => {
  assert.deepEqual(parseListTests(`${files.join('\n')}\n`), files);
});

test('--json listTests output: ONE line holding a JSON array (the MUN-JEST defect)', () => {
  assert.deepEqual(parseListTests(`${JSON.stringify(files)}\n`), files);
});

test('malformed or non-string JSON array is an error, never a bogus path', () => {
  assert.throws(() => parseListTests('["/a.spec.ts", '));
  assert.throws(() => parseListTests('[1, 2]'));
});

test('zero test files fails closed', () => {
  assert.throws(() => assertEnoughTestFiles(parseListTests('')), /0 found/);
  assert.throws(() => assertEnoughTestFiles(parseListTests('[]')), /0 found/);
  assert.throws(() => assertEnoughTestFiles(files, 3), /expected at least 3/);
  assert.doesNotThrow(() => assertEnoughTestFiles(files, 2));
  // a minimum below 1 can never switch the zero check off
  assert.throws(() => assertEnoughTestFiles([], 0), /0 found/);
});

test('per-file reports merge into one aggregate', () => {
  const a = { numTotalTests: 2, numFailedTests: 0, success: true, startTime: 20, testResults: [{ name: 'a' }], snapshot: { added: 1 } };
  const b = { numTotalTests: 3, numFailedTests: 1, success: false, startTime: 10, testResults: [{ name: 'b' }], snapshot: { added: 2 } };
  const merged = mergeJestReports([a, b]);
  assert.equal(merged.numTotalTests, 5);
  assert.equal(merged.numFailedTests, 1);
  assert.equal(merged.success, false);
  assert.equal(merged.startTime, 10);
  assert.deepEqual(merged.testResults.map((r) => r.name), ['a', 'b']);
  assert.equal(merged.snapshot.added, 3);
});

test('parseArgs defaults to concurrency 1 and strips runner-only flags from Jest args', () => {
  const parsed = parseArgs(['--min-test-files', '100', '--json', '--outputFile', '../../reports/jest.json']);
  assert.equal(parsed.concurrency, 1);
  assert.equal(parsed.minTestFiles, 100);
  assert.equal(parsed.wantsJson, true);
  assert.equal(parsed.outputFile, '../../reports/jest.json');
  assert.deepEqual(parsed.executionArgs, ['--json']);
  assert.deepEqual(parsed.discoveryArgs, ['--json']);
});

test('parseArgs accepts valid --concurrency 1..16 in both forms and after -- separator', () => {
  assert.equal(parseArgs(['--concurrency', '1']).concurrency, 1);
  assert.equal(parseArgs(['--concurrency', '4']).concurrency, 4);
  assert.equal(parseArgs(['--concurrency=8']).concurrency, 8);
  assert.equal(parseArgs(['--concurrency', String(MAX_CONCURRENCY)]).concurrency, MAX_CONCURRENCY);
  const afterSep = parseArgs(['ignored', '--', '--concurrency=3', '--passWithNoTests']);
  assert.equal(afterSep.concurrency, 3);
  assert.deepEqual(afterSep.executionArgs, ['--passWithNoTests']);
  assert.deepEqual(afterSep.discoveryArgs, ['--passWithNoTests']);
});

test('parseArgs fails closed on invalid --concurrency values', () => {
  for (const invalid of [
    ['--concurrency', '0'],
    ['--concurrency', '-1'],
    ['--concurrency', 'abc'],
    ['--concurrency', '99'],
    ['--concurrency', '17'],
    ['--concurrency', '2.5'],
    ['--concurrency', ''],
    ['--concurrency'],
    ['--concurrency=0'],
    ['--concurrency=-1'],
    ['--concurrency=abc'],
    ['--concurrency=99'],
    ['--concurrency='],
  ]) {
    assert.throws(
      () => parseArgs(invalid),
      /--concurrency/,
      `expected ${JSON.stringify(invalid)} to fail closed`,
    );
  }
});

test('partitionTestFiles always isolates source-mutating and fixed-port canary specs', () => {
  const discovered = [
    '/repo/apps/api/src/tasks/tasks.service.spec.ts',
    '/repo/apps/api/test/migration.status-mutation.spec.ts',
    '/repo/apps/api/test/outbox.replay-harness.postgres.spec.ts',
    '/repo/apps/api/test/mun-artifacts-web-canary.measure.spec.ts',
    'C:\\repo\\apps\\api\\test\\migration.status-mutation.spec.ts',
  ];

  const { parallelSafeFiles, exclusiveSerialFiles } = partitionTestFiles(discovered, DEFAULT_EXCLUSIVE_PATTERNS);

  assert.deepEqual(parallelSafeFiles, [
    '/repo/apps/api/src/tasks/tasks.service.spec.ts',
    '/repo/apps/api/test/outbox.replay-harness.postgres.spec.ts',
  ]);
  assert.deepEqual(exclusiveSerialFiles, [
    '/repo/apps/api/test/migration.status-mutation.spec.ts',
    '/repo/apps/api/test/mun-artifacts-web-canary.measure.spec.ts',
    'C:\\repo\\apps\\api\\test\\migration.status-mutation.spec.ts',
  ]);
  assert.equal(
    parallelSafeFiles.some((f) => f.includes('migration.status-mutation.spec.ts')),
    false,
  );
  assert.equal(
    parallelSafeFiles.some((f) => f.includes('mun-artifacts-web-canary.measure.spec.ts')),
    false,
  );
});

test('partitionTestFiles supports custom string and RegExp exclusive patterns', () => {
  const discovered = [
    '/repo/apps/api/test/a.spec.ts',
    '/repo/apps/api/test/b.mutator.spec.ts',
    '/repo/apps/api/test/c.spec.ts',
  ];
  const { parallelSafeFiles, exclusiveSerialFiles } = partitionTestFiles(discovered, [
    'b.mutator.spec.ts',
    /\/c\.spec\.ts$/,
  ]);
  assert.deepEqual(parallelSafeFiles, ['/repo/apps/api/test/a.spec.ts']);
  assert.deepEqual(exclusiveSerialFiles, [
    '/repo/apps/api/test/b.mutator.spec.ts',
    '/repo/apps/api/test/c.spec.ts',
  ]);
});

test('mergeOrderedReports is deterministic regardless of worker completion order', () => {
  const entryA = {
    testFile: '/repo/apps/api/src/a.spec.ts',
    report: { numTotalTests: 1, numFailedTests: 0, success: true, startTime: 30, testResults: [{ name: '/repo/apps/api/src/a.spec.ts' }] },
  };
  const entryB = {
    testFile: '/repo/apps/api/test/b.spec.ts',
    report: { numTotalTests: 2, numFailedTests: 0, success: true, startTime: 10, testResults: [{ name: '/repo/apps/api/test/b.spec.ts' }] },
  };
  const entryC = {
    testFile: '/repo/apps/api/test/migration.status-mutation.spec.ts',
    report: { numTotalTests: 5, numFailedTests: 0, success: true, startTime: 20, testResults: [{ name: '/repo/apps/api/test/migration.status-mutation.spec.ts' }] },
  };

  const order1 = mergeOrderedReports([entryA, entryB, entryC]);
  const order2 = mergeOrderedReports([entryC, entryA, entryB]);
  const order3 = mergeOrderedReports([entryB, entryC, entryA]);

  assert.deepEqual(order1, order2);
  assert.deepEqual(order1, order3);
  assert.deepEqual(
    order1.testResults.map((r) => r.name),
    [
      '/repo/apps/api/src/a.spec.ts',
      '/repo/apps/api/test/b.spec.ts',
      '/repo/apps/api/test/migration.status-mutation.spec.ts',
    ],
  );
  assert.equal(order1.numTotalTests, 8);
  assert.equal(order1.startTime, 10);
  assert.equal(order1.success, true);
});

test('buildWorkerEnv isolates DATABASE_URL and MUN0020_DB_URL while preserving MUN0021_PG_BASE_URL', () => {
  const baseEnv = {
    DATABASE_URL: 'postgresql://test:test@localhost:5432/muneral_test?schema=public',
    MUN0020_DB_URL: 'postgresql://test:test@127.0.0.1:5432/muneral_test',
    MUN0021_PG_BASE_URL: 'postgresql://test:test@localhost:5432/muneral_test',
    OTHER_VAR: 'keep-me',
  };
  const workerEnv = buildWorkerEnv(baseEnv, 'muneral_test_w2');
  assert.equal(workerEnv.DATABASE_URL, 'postgresql://test:test@localhost:5432/muneral_test_w2?schema=public');
  assert.equal(workerEnv.MUN0020_DB_URL, 'postgresql://test:test@127.0.0.1:5432/muneral_test_w2');
  assert.equal(workerEnv.MUN0021_PG_BASE_URL, baseEnv.MUN0021_PG_BASE_URL);
  assert.equal(workerEnv.OTHER_VAR, 'keep-me');
});

test('assertEphemeralPostgresUrl and withDatabaseName reject unsafe targets', () => {
  assert.doesNotThrow(() => assertEphemeralPostgresUrl('postgresql://test:test@localhost:5432/muneral_test'));
  assert.throws(() => assertEphemeralPostgresUrl('postgresql://test:test@db.example.com:5432/muneral_test'), /non-local/);
  assert.throws(() => assertEphemeralPostgresUrl('postgresql://test:test@localhost:5432/muneral_prod'), /prod/);
  assert.throws(() => withDatabaseName('postgresql://test:test@localhost:5432/muneral_test', 'bad-db;drop'), /Unsafe/);
});

test('verifyCleanWorkingTreeDelta detects leftover mutations from exclusive specs', () => {
  assert.deepEqual(
    verifyCleanWorkingTreeDelta('', '', '/repo/apps/api/test/migration.status-mutation.spec.ts'),
    { clean: true },
  );
  const dirty = verifyCleanWorkingTreeDelta(
    '',
    '?? apps/api/src/tasks/tasks.service.ts.pristine\n',
    '/repo/apps/api/test/migration.status-mutation.spec.ts',
  );
  assert.equal(dirty.clean, false);
  assert.match(dirty.message, /working tree changed after exclusive spec/);
});

test('verifyCleanWorkingTreeDelta fails closed when git status capture returns null', () => {
  const testFile = '/repo/apps/api/test/migration.status-mutation.spec.ts';

  const beforeNull = verifyCleanWorkingTreeDelta(null, '', testFile);
  assert.equal(beforeNull.clean, false);
  assert.match(beforeNull.message, /unable to verify working tree cleanliness/);
  assert.match(beforeNull.message, /\(before\)/);

  const afterNull = verifyCleanWorkingTreeDelta('', null, testFile);
  assert.equal(afterNull.clean, false);
  assert.match(afterNull.message, /unable to verify working tree cleanliness/);
  assert.match(afterNull.message, /\(after\)/);

  const bothNull = verifyCleanWorkingTreeDelta(null, null, testFile);
  assert.equal(bothNull.clean, false);
  assert.match(bothNull.message, /\(before and after\)/);
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('C304 drain barrier: waits for in-flight sibling before DB drop and reportDir removal, latches stop, skips exclusive lane, preserves original error', async () => {
  const events = [];
  const worker2Started = createDeferred();
  const releaseWorker2 = createDeferred();
  const originalError = new Error('spawn jest ENOENT');
  const loggedErrors = [];

  const testFiles = [
    '/repo/apps/api/src/a.spec.ts',
    '/repo/apps/api/src/b.spec.ts',
    '/repo/apps/api/src/c.spec.ts',
    '/repo/apps/api/test/migration.status-mutation.spec.ts',
  ];

  let mergedWritten = false;

  const suitePromise = executeIsolatedSuite({
    testFiles,
    concurrency: 2,
    executionArgs: ['--json'],
    reportDir: '/tmp/jest-isolated-c304-test',
    outputFile: '../../reports/jest.json',
    wantsJson: true,
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/muneral_test',
    },
    deps: {
      provisionWorkerDatabases: async (_baseUrl, count) => {
        events.push(`provision:${count}`);
        return Array.from({ length: count }, (_, i) => `muneral_test_w${i + 1}`);
      },
      runSingleTestFile: async (testFile) => {
        events.push(`start:${pathBase(testFile)}`);
        if (testFile.endsWith('/a.spec.ts')) {
          // Wait until worker 2 has definitely entered its in-flight test before throwing.
          await worker2Started.promise;
          events.push('throw:a.spec.ts');
          throw originalError;
        }
        if (testFile.endsWith('/b.spec.ts')) {
          worker2Started.resolve();
          await releaseWorker2.promise;
          events.push('settle:b.spec.ts');
          return {
            testFile,
            fileFailed: false,
            report: { numTotalTests: 1, numFailedTests: 0, success: true, startTime: 10, testResults: [{ name: testFile }] },
          };
        }
        throw new Error(`unexpected test file scheduled after stop latch: ${testFile}`);
      },
      dropWorkerDatabases: async (_baseUrl, dbs) => {
        events.push(`drop:${dbs.join(',')}`);
      },
      removeReportDir: (dir) => {
        events.push(`rm:${dir}`);
      },
      writeMergedReport: () => {
        mergedWritten = true;
        events.push('writeMergedReport');
      },
      captureGitPorcelainStatus: () => {
        events.push('gitStatus');
        return '';
      },
      logger: { error: (msg) => loggedErrors.push(msg) },
    },
  });

  // Ensure worker 2 is running and worker 1 has already thrown its infrastructure error.
  await worker2Started.promise;
  await new Promise((r) => setTimeout(r, 25));

  // Before worker 2 settles, neither DB cleanup nor reportDir deletion may begin,
  // and neither queued c.spec.ts nor exclusive migration.status-mutation.spec.ts may start.
  assert.equal(events.includes('throw:a.spec.ts'), true);
  assert.equal(events.some((e) => e.startsWith('drop:')), false, 'DB cleanup started before sibling settled');
  assert.equal(events.some((e) => e.startsWith('rm:')), false, 'reportDir removed before sibling settled');
  assert.equal(events.includes('start:c.spec.ts'), false, 'queued file assigned after fatalError latch');
  assert.equal(events.includes('start:migration.status-mutation.spec.ts'), false, 'exclusive lane started early');

  // Now allow worker 2 to finish.
  releaseWorker2.resolve();
  const result = await suitePromise;

  assert.equal(result.failed, true);
  assert.equal(result.fatalError, originalError);
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(mergedWritten, false, 'must not emit aggregate report after infrastructure failure');
  assert.equal(events.includes('start:c.spec.ts'), false, 'queued file must never start after stop latch');
  assert.equal(events.includes('start:migration.status-mutation.spec.ts'), false, 'exclusive lane must never run');
  assert.equal(events.includes('gitStatus'), false, 'exclusive lane cleanliness check must never run');

  const settleIdx = events.indexOf('settle:b.spec.ts');
  const dropIdx = events.indexOf('drop:muneral_test_w1,muneral_test_w2');
  const rmIdx = events.indexOf('rm:/tmp/jest-isolated-c304-test');
  assert.ok(settleIdx !== -1 && dropIdx !== -1 && rmIdx !== -1, `missing expected lifecycle events: ${JSON.stringify(events)}`);
  assert.ok(settleIdx < dropIdx, `expected sibling settle before DB drop, got ${JSON.stringify(events)}`);
  assert.ok(dropIdx < rmIdx, `expected DB drop before reportDir removal, got ${JSON.stringify(events)}`);
});

test('C304 error preservation: cleanup errors are reported separately and never mask original fatalError', async () => {
  const originalError = new SyntaxError('Unexpected end of JSON input');
  const dbCleanupError = new Error('connection terminated unexpectedly during DROP DATABASE');
  const dirCleanupError = new Error('EBUSY removing reportDir');
  const loggedErrors = [];

  const result = await executeIsolatedSuite({
    testFiles: ['/repo/apps/api/src/a.spec.ts', '/repo/apps/api/src/b.spec.ts'],
    concurrency: 2,
    executionArgs: ['--json'],
    reportDir: '/tmp/jest-isolated-c304-cleanup',
    outputFile: '../../reports/jest.json',
    wantsJson: true,
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/muneral_test',
    },
    deps: {
      provisionWorkerDatabases: async () => ['muneral_test_w1', 'muneral_test_w2'],
      runSingleTestFile: async (testFile) => {
        if (testFile.endsWith('/a.spec.ts')) throw originalError;
        return { testFile, fileFailed: false, report: null };
      },
      dropWorkerDatabases: async () => {
        throw dbCleanupError;
      },
      removeReportDir: () => {
        throw dirCleanupError;
      },
      writeMergedReport: () => {
        throw new Error('should not write merged report');
      },
      logger: { error: (msg) => loggedErrors.push(msg) },
    },
  });

  assert.equal(result.failed, true);
  assert.equal(result.fatalError, originalError);
  assert.deepEqual(result.cleanupErrors, [dbCleanupError, dirCleanupError]);
  assert.equal(loggedErrors.some((m) => m.includes(dbCleanupError.message)), true);
  assert.equal(loggedErrors.some((m) => m.includes(dirCleanupError.message)), true);
});

test('positive normal parallel drain preserves ordinary failed-test reporting and runs exclusive lane after DB drop', async () => {
  const events = [];
  let mergedEntries = null;

  const result = await executeIsolatedSuite({
    testFiles: [
      '/repo/apps/api/src/a.spec.ts',
      '/repo/apps/api/src/b.spec.ts',
      '/repo/apps/api/test/migration.status-mutation.spec.ts',
    ],
    concurrency: 2,
    executionArgs: ['--json'],
    reportDir: '/tmp/jest-isolated-normal',
    outputFile: '../../reports/jest.json',
    wantsJson: true,
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/muneral_test',
    },
    deps: {
      provisionWorkerDatabases: async (_baseUrl, count) => {
        events.push(`provision:${count}`);
        return ['muneral_test_w1', 'muneral_test_w2'];
      },
      runSingleTestFile: async (testFile) => {
        events.push(`run:${pathBase(testFile)}`);
        const isOrdinaryFailure = testFile.endsWith('/b.spec.ts');
        return {
          testFile,
          fileFailed: isOrdinaryFailure,
          report: {
            numTotalTests: 1,
            numFailedTests: isOrdinaryFailure ? 1 : 0,
            success: !isOrdinaryFailure,
            startTime: 10,
            testResults: [{ name: testFile }],
          },
        };
      },
      dropWorkerDatabases: async () => {
        events.push('drop');
      },
      captureGitPorcelainStatus: () => '',
      writeMergedReport: (_outputFile, entries) => {
        mergedEntries = entries;
        events.push('writeMergedReport');
      },
      removeReportDir: () => {
        events.push('rm');
      },
      logger: { error: () => {} },
    },
  });

  assert.equal(result.failed, true, 'ordinary Jest test failure must mark run failed');
  assert.equal(result.fatalError, null, 'ordinary Jest test failure is not an infrastructure fatalError');
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(mergedEntries.length, 3);
  assert.ok(events.indexOf('drop') < events.indexOf('run:migration.status-mutation.spec.ts'));
  assert.ok(events.indexOf('writeMergedReport') < events.indexOf('rm'));
});

test('serial default (concurrency 1) executes sequentially without worker DB provisioning', async () => {
  const events = [];
  let mergedEntries = null;

  const result = await executeIsolatedSuite({
    testFiles: [
      '/repo/apps/api/src/a.spec.ts',
      '/repo/apps/api/test/migration.status-mutation.spec.ts',
    ],
    concurrency: 1,
    executionArgs: ['--json'],
    reportDir: '/tmp/jest-isolated-serial',
    outputFile: '../../reports/jest.json',
    wantsJson: true,
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/muneral_test',
    },
    deps: {
      provisionWorkerDatabases: async () => {
        throw new Error('serial mode must not provision worker DBs');
      },
      dropWorkerDatabases: async () => {
        throw new Error('serial mode must not drop worker DBs');
      },
      runSingleTestFile: async (testFile) => {
        events.push(`run:${pathBase(testFile)}`);
        return {
          testFile,
          fileFailed: false,
          report: { numTotalTests: 1, numFailedTests: 0, success: true, startTime: 5, testResults: [{ name: testFile }] },
        };
      },
      writeMergedReport: (_outputFile, entries) => {
        mergedEntries = entries;
        events.push('writeMergedReport');
      },
      removeReportDir: () => {
        events.push('rm');
      },
      logger: { error: () => {} },
    },
  });

  assert.equal(result.failed, false);
  assert.equal(result.fatalError, null);
  assert.deepEqual(result.cleanupErrors, []);
  assert.equal(mergedEntries.length, 2);
  assert.deepEqual(events, [
    'run:a.spec.ts',
    'run:migration.status-mutation.spec.ts',
    'writeMergedReport',
    'rm',
  ]);
});

function pathBase(filePath) {
  return filePath.split('/').pop();
}

test('orderParallelFiles places e2e and postgres specs first while preserving relative order', () => {
  const input = [
    'test/alpha.spec.ts',
    'test/task-content.e2e.spec.ts',
    'test/beta.unit.spec.ts',
    'test/outbox.relay.postgres.spec.ts',
    'test/gamma.spec.ts',
  ];
  assert.deepEqual(orderParallelFiles(input), [
    'test/task-content.e2e.spec.ts',
    'test/outbox.relay.postgres.spec.ts',
    'test/alpha.spec.ts',
    'test/beta.unit.spec.ts',
    'test/gamma.spec.ts',
  ]);
});

test('orderParallelFiles schedules mutation-evidence.spec.ts in the heavy LPT wave ahead of fast unit specs', () => {
  const ordered = orderParallelFiles([
    'test/bind-host.spec.ts',
    'test/mutation-evidence.spec.ts',
    'test/build-info.spec.ts',
    'test/task-content.e2e.spec.ts',
  ]);
  assert.deepEqual(ordered, [
    'test/mutation-evidence.spec.ts',
    'test/task-content.e2e.spec.ts',
    'test/bind-host.spec.ts',
    'test/build-info.spec.ts',
  ]);
});
