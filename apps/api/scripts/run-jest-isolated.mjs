import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertEnoughTestFiles, mergeJestReports, parseListTests } from './jest-list-tests.mjs';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const jestCli = path.join(apiRoot, 'node_modules/jest/bin/jest.js');

export const MAX_CONCURRENCY = 16;

// Inventoried suites that mutate canonical repository/workspace files, bind fixed ports,
// or spawn nested test runners. These MUST run exclusively in serial after all parallel
// workers have completely drained.
export const DEFAULT_EXCLUSIVE_PATTERNS = Object.freeze([
  /(?:^|\/)migration\.status-mutation\.spec\.ts$/,
  /(?:^|\/)mun-artifacts-web-canary\.measure\.spec\.ts$/,
]);

const FORBIDDEN_DB_SUBSTRINGS = Object.freeze([
  'prod',
  'production',
  'rds.amazonaws.com',
  'supabase',
  'neon.tech',
]);

const SAFE_PG_IDENTIFIER = /^[a-zA-Z0-9_]+$/;

function parseStrictIntOption(flagName, rawValue, { min, max }) {
  if (rawValue === undefined || rawValue === null) {
    throw new Error(`${flagName} requires an integer between ${min} and ${max}`);
  }
  const trimmed = String(rawValue).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max} (got ${JSON.stringify(rawValue)})`);
  }
  const value = Number(trimmed);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${flagName} must be an integer between ${min} and ${max} (got ${value})`);
  }
  return value;
}

/**
 * Parse CLI arguments for run-jest-isolated.mjs.
 * Runner-only flags (`--min-test-files`, `--concurrency`) are consumed here and never
 * forwarded to Jest. Default concurrency is strictly 1 until parallel runs are qualified.
 *
 * @param {string[]} argv arguments after script path (e.g. `process.argv.slice(2)`)
 */
export function parseArgs(argv) {
  const separatorIndex = argv.indexOf('--');
  const rawArgs = separatorIndex === -1
    ? argv
    : argv.slice(separatorIndex + 1);

  let minTestFiles = 1;
  let concurrency = 1;
  const requestedArgs = [];

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg === '--min-test-files') {
      minTestFiles = parseStrictIntOption('--min-test-files', rawArgs[i + 1], {
        min: 1,
        max: Number.MAX_SAFE_INTEGER,
      });
      i += 1;
    } else if (arg.startsWith('--min-test-files=')) {
      minTestFiles = parseStrictIntOption(
        '--min-test-files',
        arg.slice('--min-test-files='.length),
        { min: 1, max: Number.MAX_SAFE_INTEGER },
      );
    } else if (arg === '--concurrency') {
      concurrency = parseStrictIntOption('--concurrency', rawArgs[i + 1], {
        min: 1,
        max: MAX_CONCURRENCY,
      });
      i += 1;
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parseStrictIntOption(
        '--concurrency',
        arg.slice('--concurrency='.length),
        { min: 1, max: MAX_CONCURRENCY },
      );
    } else {
      requestedArgs.push(arg);
    }
  }

  // Split the requested args into discovery args and per-file execution args.
  // --outputFile is handled here: each per-file run writes its own report and the runner merges
  // them (a shared --outputFile would be overwritten by every file, leaving only the last one).
  const executionArgs = [];
  let skipRequestedTestPaths = false;
  let outputFile = null;
  for (let i = 0; i < requestedArgs.length; i += 1) {
    const arg = requestedArgs[i];
    if (arg === '--runTestsByPath') {
      skipRequestedTestPaths = true;
      continue;
    }
    if (arg.startsWith('--runTestsByPath=')) continue;
    if (skipRequestedTestPaths && !arg.startsWith('-')) continue;
    skipRequestedTestPaths = false;
    if (arg === '--outputFile') {
      outputFile = requestedArgs[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith('--outputFile=')) {
      outputFile = arg.slice('--outputFile='.length);
      continue;
    }
    executionArgs.push(arg);
  }

  const wantsJson = executionArgs.includes('--json');
  // Discovery sees every requested arg except --outputFile (it must not write the report).
  const discoveryArgs = requestedArgs.filter((arg, i) => {
    if (arg === '--outputFile' || arg.startsWith('--outputFile=')) return false;
    return requestedArgs[i - 1] !== '--outputFile';
  });

  return {
    minTestFiles,
    concurrency,
    requestedArgs,
    executionArgs,
    discoveryArgs,
    outputFile,
    wantsJson,
  };
}

/**
 * Partition discovered test files into parallel-safe and exclusive-serial lanes.
 *
 * @param {string[]} files
 * @param {ReadonlyArray<RegExp | string>} [exclusivePatterns]
 * @returns {{ parallelSafeFiles: string[], exclusiveSerialFiles: string[] }}
 */
export function partitionTestFiles(files, exclusivePatterns = DEFAULT_EXCLUSIVE_PATTERNS) {
  const parallelSafeFiles = [];
  const exclusiveSerialFiles = [];

  for (const file of files) {
    const normalized = String(file).replace(/\\/g, '/');
    const isExclusive = exclusivePatterns.some((pattern) => {
      if (pattern instanceof RegExp) return pattern.test(normalized);
      if (typeof pattern === 'string') {
        const normPattern = pattern.replace(/\\/g, '/');
        return (
          normalized === normPattern ||
          normalized.endsWith(`/${normPattern}`) ||
          normalized.endsWith(normPattern)
        );
      }
      return false;
    });
    if (isExclusive) exclusiveSerialFiles.push(file);
    else parallelSafeFiles.push(file);
  }

  return { parallelSafeFiles, exclusiveSerialFiles };
}

const HEAVY_DB_SPEC_PATTERN = /(?:\.(?:e2e|postgres)|(?:^|\/)mutation-evidence)\.spec\.ts$/;

/**
 * Longest-processing-time-first (LPT) stable ordering for parallel-safe specs.
 * Schedules heavy database/e2e specs ahead of fast unit specs so parallel
 * workers do not leave a multi-second straggler tail at the end of the run.
 *
 * @param {string[]} files
 * @returns {string[]}
 */
export function orderParallelFiles(files) {
  const heavy = [];
  const fast = [];
  for (const file of files) {
    const normalized = String(file).replace(/\\/g, '/');
    if (HEAVY_DB_SPEC_PATTERN.test(normalized)) heavy.push(file);
    else fast.push(file);
  }
  return [...heavy, ...fast];
}

/**
 * Refuse to create or drop worker databases on any non-local or production-like URL.
 * Mirrors the safety invariant in `apps/api/test/support/disposable-postgres.ts`.
 *
 * @param {string} connectionString
 */
export function assertEphemeralPostgresUrl(connectionString) {
  const parsed = new URL(connectionString);
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Refusing non-PostgreSQL protocol "${parsed.protocol}" for worker DB provisioning`);
  }
  const host = parsed.hostname;
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1') {
    throw new Error(`Refusing to provision worker databases on non-local host "${host}"`);
  }
  const lower = connectionString.toLowerCase();
  for (const forbidden of FORBIDDEN_DB_SUBSTRINGS) {
    if (lower.includes(forbidden)) {
      throw new Error(`Refusing to provision worker databases against URL containing "${forbidden}"`);
    }
  }
}

/**
 * Swap the database component of a PostgreSQL connection string while preserving
 * credentials, host, port, and query parameters.
 *
 * @param {string} connectionString
 * @param {string} dbName
 * @returns {string}
 */
export function withDatabaseName(connectionString, dbName) {
  if (!SAFE_PG_IDENTIFIER.test(dbName)) {
    throw new Error(`Unsafe PostgreSQL database identifier: ${JSON.stringify(dbName)}`);
  }
  const parsed = new URL(connectionString);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

/**
 * Build an isolated worker environment preserving both `DATABASE_URL` and `MUN0020_DB_URL`
 * (rewritten to `workerDbName` when set) and preserving `MUN0021_PG_BASE_URL` disposable semantics.
 *
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {string | null} workerDbName
 * @returns {NodeJS.ProcessEnv}
 */
export function buildWorkerEnv(baseEnv, workerDbName) {
  const env = { ...baseEnv };
  if (!workerDbName) return env;

  if (baseEnv.DATABASE_URL) {
    assertEphemeralPostgresUrl(baseEnv.DATABASE_URL);
    env.DATABASE_URL = withDatabaseName(baseEnv.DATABASE_URL, workerDbName);
  }
  if (baseEnv.MUN0020_DB_URL) {
    assertEphemeralPostgresUrl(baseEnv.MUN0020_DB_URL);
    env.MUN0020_DB_URL = withDatabaseName(baseEnv.MUN0020_DB_URL, workerDbName);
  }
  return env;
}

/**
 * Merge per-file Jest JSON reports in deterministic lexicographic `testFile` order,
 * independent of parallel worker completion order.
 *
 * @param {Array<{ testFile: string, report: object }>} entries
 */
export function mergeOrderedReports(entries) {
  if (entries.length === 0) return null;
  const sorted = [...entries].sort((a, b) => (
    a.testFile < b.testFile ? -1 : a.testFile > b.testFile ? 1 : 0
  ));
  return mergeJestReports(sorted.map((entry) => entry.report));
}

/**
 * Verify that an exclusive serial spec did not leave behind un-restored repository mutations.
 *
 * @param {string | null} beforeStatus output of `git status --porcelain` before the spec
 * @param {string | null} afterStatus output of `git status --porcelain` after the spec
 * @param {string} testFile
 * @returns {{ clean: boolean, message?: string }}
 */
export function verifyCleanWorkingTreeDelta(beforeStatus, afterStatus, testFile) {
  if (
    beforeStatus === null ||
    afterStatus === null ||
    typeof beforeStatus !== 'string' ||
    typeof afterStatus !== 'string'
  ) {
    const missing = [];
    if (beforeStatus === null || typeof beforeStatus !== 'string') missing.push('before');
    if (afterStatus === null || typeof afterStatus !== 'string') missing.push('after');
    return {
      clean: false,
      message:
        `unable to verify working tree cleanliness for exclusive spec ${testFile}: ` +
        `git status capture failed (${missing.join(' and ')}).`,
    };
  }
  const beforeNorm = beforeStatus.trimEnd();
  const afterNorm = afterStatus.trimEnd();
  if (beforeNorm !== afterNorm) {
    return {
      clean: false,
      message:
        `working tree changed after exclusive spec ${testFile}; ` +
        `expected clean restoration.\nBefore:\n${beforeNorm || '(clean)'}\nAfter:\n${afterNorm || '(clean)'}`,
    };
  }
  return { clean: true };
}

function captureGitPorcelainStatus(cwd) {
  const res = spawnSync('git', ['status', '--porcelain'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? '';
}

async function provisionWorkerDatabases(baseUrl, workerCount) {
  assertEphemeralPostgresUrl(baseUrl);
  const parsed = new URL(baseUrl);
  const baseDbName = parsed.pathname.replace(/^\/+/, '');
  if (!SAFE_PG_IDENTIFIER.test(baseDbName)) {
    throw new Error(`Unsafe base PostgreSQL database identifier: ${JSON.stringify(baseDbName)}`);
  }

  const { default: pg } = await import('pg');
  const { Client } = pg;
  const adminUrl = withDatabaseName(baseUrl, 'postgres');
  const client = new Client({ connectionString: adminUrl });
  await client.connect();

  const created = [];
  try {
    // Terminate lingering idle backends on the ephemeral template DB so
    // CREATE DATABASE ... TEMPLATE never throws SQLSTATE 55006.
    await client.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [baseDbName],
    );
    for (let k = 1; k <= workerCount; k += 1) {
      const workerDb = `${baseDbName}_w${k}`;
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [workerDb],
      );
      await client.query(`DROP DATABASE IF EXISTS "${workerDb}"`);
      await client.query(`CREATE DATABASE "${workerDb}" TEMPLATE "${baseDbName}"`);
      created.push(workerDb);
    }
    return created;
  } catch (error) {
    for (const workerDb of created) {
      try {
        await client.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [workerDb],
        );
        await client.query(`DROP DATABASE IF EXISTS "${workerDb}"`);
      } catch {
        // Best-effort rollback of partially created worker DBs before rethrowing.
      }
    }
    throw error;
  } finally {
    await client.end();
  }
}

async function dropWorkerDatabases(baseUrl, workerDbNames) {
  if (!baseUrl || workerDbNames.length === 0) return;
  assertEphemeralPostgresUrl(baseUrl);
  const parsed = new URL(baseUrl);
  const baseDbName = parsed.pathname.replace(/^\/+/, '');
  if (!SAFE_PG_IDENTIFIER.test(baseDbName)) {
    throw new Error(`Unsafe base PostgreSQL database identifier: ${JSON.stringify(baseDbName)}`);
  }
  const ownedWorkerPattern = new RegExp(`^${baseDbName}_w[1-9]\\d*$`);
  for (const workerDb of workerDbNames) {
    if (!SAFE_PG_IDENTIFIER.test(workerDb) || !ownedWorkerPattern.test(workerDb)) {
      throw new Error(
        `Refusing to drop non-worker database ${JSON.stringify(workerDb)} for base ${JSON.stringify(baseDbName)}`,
      );
    }
  }
  const { default: pg } = await import('pg');
  const { Client } = pg;
  const adminUrl = withDatabaseName(baseUrl, 'postgres');
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  const failures = [];
  try {
    for (const workerDb of workerDbNames) {
      try {
        await client.query(
          'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
          [workerDb],
        );
        await client.query(`DROP DATABASE IF EXISTS "${workerDb}"`);
      } catch (error) {
        failures.push(`${workerDb}: ${error.message}`);
      }
    }
  } finally {
    await client.end();
  }
  if (failures.length > 0) {
    throw new Error(`failed to drop worker databases: ${failures.join('; ')}`);
  }
}

function runJest(args, { captureStdout = false, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [jestCli, ...args], {
      cwd: apiRoot,
      stdio: captureStdout ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      env,
    });
    let stdout = '';
    if (captureStdout) child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout }));
  });
}

async function runSingleTestFile(testFile, index, { executionArgs, reportDir, env }) {
  const fileArgs = ['--runInBand', '--runTestsByPath', testFile, ...executionArgs];
  const reportPath = reportDir ? path.join(reportDir, `${index}.json`) : null;
  if (reportPath) fileArgs.push('--outputFile', reportPath);

  const result = await runJest(fileArgs, { env });
  let fileFailed = result.code !== 0 || Boolean(result.signal);
  let report = null;

  if (reportPath) {
    if (existsSync(reportPath)) {
      report = JSON.parse(readFileSync(reportPath, 'utf8'));
    } else {
      fileFailed = true; // jest crashed before writing its report
    }
  }

  return { testFile, fileFailed, report };
}

function writeMergedReportFile(outputFile, reportEntries) {
  const target = path.resolve(apiRoot, outputFile);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(mergeOrderedReports(reportEntries))}\n`);
}

function removeReportDirDefault(reportDir) {
  rmSync(reportDir, { recursive: true, force: true });
}

/**
 * Execute discovered test files in either serial (`concurrency === 1`) or partitioned
 * parallel + exclusive-serial mode (`concurrency > 1`).
 *
 * On any exceptional infrastructure error (e.g., spawn failure, corrupt JSON report, DB
 * provisioning error), latches `fatalError`, immediately stops assigning queued files,
 * waits for every started worker and its owned child process to settle before dropping
 * disposable worker databases or deleting `reportDir`, skips the exclusive serial lane
 * and aggregate report emission, and reports any cleanup errors separately without
 * masking the original `fatalError`.
 */
export async function executeIsolatedSuite({
  testFiles,
  concurrency,
  executionArgs,
  reportDir,
  outputFile,
  wantsJson,
  env = process.env,
  deps = {},
}) {
  const runFile = deps.runSingleTestFile ?? runSingleTestFile;
  const provisionDbs = deps.provisionWorkerDatabases ?? provisionWorkerDatabases;
  const dropDbs = deps.dropWorkerDatabases ?? dropWorkerDatabases;
  const captureGitStatus = deps.captureGitPorcelainStatus ?? captureGitPorcelainStatus;
  const removeReportDir = deps.removeReportDir ?? removeReportDirDefault;
  const writeMergedReport = deps.writeMergedReport ?? writeMergedReportFile;
  const logger = deps.logger ?? console;

  let failed = false;
  let fatalError = null;
  const secondaryErrors = [];
  const cleanupErrors = [];
  const reportEntries = [];
  let reportIndex = 0;

  try {
    if (concurrency === 1) {
      // Exact existing serial execution path (zero regression).
      for (const testFile of testFiles) {
        const outcome = await runFile(testFile, reportIndex++, {
          executionArgs,
          reportDir,
          env,
        });
        if (outcome.fileFailed) failed = true;
        if (outcome.report) reportEntries.push({ testFile: outcome.testFile, report: outcome.report });
      }
    } else {
      const { parallelSafeFiles: rawParallelSafeFiles, exclusiveSerialFiles } = partitionTestFiles(testFiles);
      const parallelSafeFiles = orderParallelFiles(rawParallelSafeFiles);
      logger.error(
        `run-jest-isolated: partitioned into ${parallelSafeFiles.length} parallel-safe and ` +
          `${exclusiveSerialFiles.length} exclusive-serial test files`,
      );

      // Phase 1: Parallel-safe lane across up to N worker slots with per-worker disposable DBs.
      if (parallelSafeFiles.length > 0) {
        const workerCount = Math.min(concurrency, parallelSafeFiles.length);
        const baseDbUrl = env.DATABASE_URL || env.MUN0020_DB_URL || null;
        let workerDbNames = [];

        if (baseDbUrl) {
          workerDbNames = await provisionDbs(baseDbUrl, workerCount);
        }

        let nextFileIdx = 0;
        try {
          const workers = Array.from({ length: workerCount }, (_, slot) => (async () => {
            try {
              const workerDb = workerDbNames[slot] ?? null;
              const workerEnv = buildWorkerEnv(env, workerDb);
              for (;;) {
                if (fatalError !== null) break;
                const current = nextFileIdx;
                if (current >= parallelSafeFiles.length) break;
                nextFileIdx += 1;
                const testFile = parallelSafeFiles[current];
                const idx = reportIndex++;
                const outcome = await runFile(testFile, idx, {
                  executionArgs,
                  reportDir,
                  env: workerEnv,
                });
                if (outcome.fileFailed) failed = true;
                if (outcome.report) {
                  reportEntries.push({ testFile: outcome.testFile, report: outcome.report });
                }
              }
            } catch (error) {
              if (fatalError === null) {
                fatalError = error;
              } else {
                secondaryErrors.push(error);
              }
            }
          })());

          // Drain barrier: wait for every started worker and its owned Jest child to settle
          // before dropping disposable worker databases or deleting reportDir.
          const settled = await Promise.allSettled(workers);
          for (const outcome of settled) {
            if (outcome.status === 'rejected') {
              if (fatalError === null) {
                fatalError = outcome.reason;
              } else {
                secondaryErrors.push(outcome.reason);
              }
            }
          }
        } finally {
          if (baseDbUrl && workerDbNames.length > 0) {
            try {
              await dropDbs(baseDbUrl, workerDbNames);
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
              logger.error(
                `run-jest-isolated: cleanup error dropping worker databases: ${cleanupError.message}`,
              );
            }
          }
        }
      }

      // After an infrastructure or DB cleanup failure, never enter the exclusive serial lane
      // and never emit an aggregate report.
      if (fatalError === null && cleanupErrors.length === 0) {
        // Phase 2: Exclusive serial lane (0 concurrent workers) with pre/post cleanliness checks.
        for (const testFile of exclusiveSerialFiles) {
          const beforeStatus = captureGitStatus(apiRoot);
          const outcome = await runFile(testFile, reportIndex++, {
            executionArgs,
            reportDir,
            env,
          });
          const afterStatus = captureGitStatus(apiRoot);
          const cleanliness = verifyCleanWorkingTreeDelta(beforeStatus, afterStatus, testFile);
          if (!cleanliness.clean) {
            logger.error(`run-jest-isolated: ${cleanliness.message}`);
            failed = true;
          }
          if (outcome.fileFailed) failed = true;
          if (outcome.report) {
            reportEntries.push({ testFile: outcome.testFile, report: outcome.report });
          }
        }
      }
    }

    if (fatalError === null && cleanupErrors.length === 0 && outputFile && wantsJson) {
      writeMergedReport(outputFile, reportEntries);
    }
  } catch (error) {
    if (fatalError === null) {
      fatalError = error;
    } else {
      secondaryErrors.push(error);
    }
  } finally {
    if (reportDir) {
      try {
        removeReportDir(reportDir);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
        logger.error(
          `run-jest-isolated: cleanup error removing report directory ${reportDir}: ${cleanupError.message}`,
        );
      }
    }
  }

  for (const extraError of secondaryErrors) {
    logger.error(
      `run-jest-isolated: additional worker infrastructure error: ${extraError?.message ?? extraError}`,
    );
  }

  if (fatalError !== null || cleanupErrors.length > 0) {
    failed = true;
  }

  return {
    failed,
    fatalError,
    cleanupErrors,
    secondaryErrors,
    reportEntries,
  };
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    console.error(`run-jest-isolated: ${error.message}`);
    process.exit(2);
  }

  const {
    minTestFiles,
    concurrency,
    executionArgs,
    discoveryArgs,
    outputFile,
    wantsJson,
  } = parsed;

  const discovery = await runJest(['--listTests', '--runInBand', ...discoveryArgs], { captureStdout: true });
  if (discovery.code !== 0) process.exit(discovery.code ?? 1);

  let testFiles;
  try {
    testFiles = parseListTests(discovery.stdout);
    assertEnoughTestFiles(testFiles, minTestFiles);
  } catch (error) {
    console.error(`run-jest-isolated: ${error.message}`);
    process.exit(1);
  }
  console.error(
    `run-jest-isolated: ${testFiles.length} test files discovered (minimum ${minTestFiles}, concurrency ${concurrency})`,
  );

  const reportDir = outputFile && wantsJson ? mkdtempSync(path.join(tmpdir(), 'jest-isolated-')) : null;
  const result = await executeIsolatedSuite({
    testFiles,
    concurrency,
    executionArgs,
    reportDir,
    outputFile,
    wantsJson,
    env: process.env,
  });

  if (result.fatalError) {
    console.error(
      `run-jest-isolated: fatal infrastructure error: ${result.fatalError.stack || result.fatalError.message}`,
    );
    process.exitCode = 1;
    return;
  }

  if (result.cleanupErrors.length > 0) {
    process.exitCode = 1;
    return;
  }

  if (result.failed) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await main();
}
