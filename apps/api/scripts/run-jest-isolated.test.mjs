import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEnoughTestFiles, mergeJestReports, parseListTests } from './jest-list-tests.mjs';
import {
  DEFAULT_EXCLUSIVE_PATTERNS,
  MAX_CONCURRENCY,
  assertEphemeralPostgresUrl,
  buildWorkerEnv,
  mergeOrderedReports,
  parseArgs,
  partitionTestFiles,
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
