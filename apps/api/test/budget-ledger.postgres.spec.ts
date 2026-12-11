// R2.5 authoritative concurrent reservation ledger — disposable PostgreSQL 16
// proofs (Arcana-Brain C334 section 3, five mandatory cases).
//
//   1. Two-worker barrier-synchronized concurrent reservation exhaustion:
//      the allocation can fund either request but not both; exactly one
//      commits and dispatches, one is refused, the invariant holds.
//   2. Completion, duplicate settlement, post-lock clock_timestamp() timeout,
//      cancellation and recovery (fresh PrismaClient + service).
//   3. Single-counted child allocation within the parent total.
//   4. Conservative unknown-charge exposure preservation.
//   5. Injected lost settlement acknowledgement + repeated reconciliation while
//      a second worker holds active capacity.
//
// Scope: component proofs only. They do not substitute for integrated
// R1+R2+R3 multi-worker execution or OS/DB crash recovery (NOT_MEASURED).

import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';

import { BudgetLedgerService } from '../src/budget-ledger/budget-ledger.service.js';
import {
  IdempotencyCollisionError,
  InsufficientHeadroomError,
  ReservationNotExpiredError,
  ReservationStateError,
  SettlementExceedsReservationError,
} from '../src/budget-ledger/budget-ledger.errors.js';
import type {
  ReservationOutcome,
  SettlementOutcome,
  TransitionOutcome,
} from '../src/budget-ledger/budget-ledger.types.js';
import type { TransactionalClient } from '../src/execution-authority/execution-authority.service.js';
import { createDisposablePostgres } from './support/disposable-postgres.js';

const nodeRequire = createRequire(import.meta.url);

const pg = createDisposablePostgres('budget-ledger-r25');

beforeAll(async () => {
  await pg.start();
}, 120_000);

afterAll(async () => {
  await pg.stop();
}, 30_000);

const LONG_TTL_MS = 10 * 60_000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any;

function makePrismaClient(): Client {
  const { PrismaClient } = nodeRequire('@prisma/client');
  const { PrismaPg } = nodeRequire('@prisma/adapter-pg');
  const adapter = new PrismaPg({ connectionString: pg.url() });
  return new PrismaClient({ adapter });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** A reusable N-party barrier: every party resumes only once all arrived. */
function createBarrier(parties: number): { arrive: () => Promise<void>; arrived: () => number } {
  let count = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return {
    arrive: async () => {
      count += 1;
      if (count === parties) open();
      await gate;
    },
    arrived: () => count,
  };
}

describe('R2.5 budget reservation ledger — PostgreSQL 16 proofs', () => {
  let prisma: Client;
  let service: BudgetLedgerService;
  const extraClients: Client[] = [];

  beforeAll(async () => {
    prisma = makePrismaClient();
    service = new BudgetLedgerService();
  });

  afterAll(async () => {
    for (const c of extraClients) await c.$disconnect().catch(() => undefined);
    if (prisma) await prisma.$disconnect();
  });

  function freshClient(): Client {
    const c = makePrismaClient();
    extraClients.push(c);
    return c;
  }

  async function newAllocation(limit: bigint): Promise<string> {
    const id = randomUUID();
    const out = await service.createAllocation(prisma, {
      id,
      label: `alloc-${id.slice(0, 8)}`,
      authorizedLimit: limit,
    });
    expect(out).not.toBeInstanceOf(Error);
    return id;
  }

  /** Read through the Prisma model (exercises schema <-> migration mapping). */
  async function readAllocation(id: string, client: Client = prisma) {
    return client.budgetAllocation.findUniqueOrThrow({ where: { id } });
  }

  async function assertInvariant(id: string, client: Client = prisma) {
    const a = await readAllocation(id, client);
    const used =
      a.childAllocated + a.settledSpend + a.reservedExposure + a.unresolvedExposure;
    expect(used <= a.authorizedLimit).toBe(true);
    for (const v of [a.childAllocated, a.settledSpend, a.reservedExposure, a.unresolvedExposure]) {
      expect(v >= 0n).toBe(true);
    }
    // Reserved and unresolved exposure equal the sum of their reservations.
    const rows = await client.budgetReservation.findMany({ where: { allocationId: id } });
    const sum = (status: string) =>
      rows
        .filter((r: { status: string }) => r.status === status)
        .reduce((acc: bigint, r: { reservedAmount: bigint }) => acc + r.reservedAmount, 0n);
    expect(a.reservedExposure).toBe(sum('reserved'));
    expect(a.unresolvedExposure).toBe(sum('unresolved'));
    const settled = rows
      .filter((r: { status: string }) => r.status === 'settled')
      .reduce((acc: bigint, r: { settledAmount: bigint }) => acc + r.settledAmount, 0n);
    expect(a.settledSpend).toBe(settled);
    return a;
  }

  async function ledgerCount(where: Record<string, unknown>): Promise<number> {
    return prisma.budgetLedgerEntry.count({ where });
  }

  /** Sessions of THIS disposable database that are waiting on a lock. */
  async function lockWaiters(): Promise<number> {
    const rows = (await prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS cnt FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )) as Array<{ cnt: number }>;
    return Number(rows[0]?.cnt ?? 0);
  }

  async function waitForLockWaiters(n: number, timeoutMs = 10_000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let seen = 0;
    while (Date.now() < deadline) {
      seen = await lockWaiters();
      if (seen >= n) return seen;
      await sleep(20);
    }
    return seen;
  }

  /**
   * Hold FOR UPDATE on an allocation row from a separate connection until
   * `release()` is called.
   */
  async function holdAllocationLock(allocationId: string) {
    const gateClient = freshClient();
    let release!: () => void;
    const released = new Promise<void>((r) => {
      release = r;
    });
    let acquired!: () => void;
    const held = new Promise<void>((r) => {
      acquired = r;
    });
    const tx = gateClient.$transaction(
      async (t: Client) => {
        await t.$queryRaw`SELECT id FROM public.budget_allocations WHERE id = ${allocationId}::uuid FOR UPDATE`;
        acquired();
        await released;
      },
      { timeout: 30_000, maxWait: 10_000 },
    );
    await held;
    return {
      release: async () => {
        release();
        await tx;
      },
      abort: async () => {
        release();
        await tx.catch(() => undefined);
      },
    };
  }

  // -------------------------------------------------------------------------
  // 1. Two-worker barrier-synchronized concurrent reservation exhaustion
  // -------------------------------------------------------------------------
  it('1. two workers released at a barrier contend for one allocation: exactly one commits and dispatches', async () => {
    const allocationId = await newAllocation(100n);
    const workerA = { client: freshClient(), service: new BudgetLedgerService() };
    const workerB = { client: freshClient(), service: new BudgetLedgerService() };
    // Warm both connections so the race is not decided by connection setup.
    await workerA.client.$queryRaw`SELECT 1`;
    await workerB.client.$queryRaw`SELECT 1`;

    const gate = await holdAllocationLock(allocationId);
    const barrier = createBarrier(2);
    const dispatched: string[] = [];

    const runWorker = async (
      name: string,
      w: { client: Client; service: BudgetLedgerService },
    ): Promise<ReservationOutcome | Error> => {
      await barrier.arrive();
      const out = await w.service.reserve(w.client, {
        allocationId,
        idempotencyKey: `worker-${name}`,
        amount: 60n,
        ttlMs: LONG_TTL_MS,
        providerCapEnforced: true,
      });
      // Dispatch decision is taken only on the resolved (committed) outcome.
      if (!(out instanceof Error) && out.dispatchAllowed) dispatched.push(name);
      return out;
    };

    let results: Array<ReservationOutcome | Error>;
    try {
      const pA = runWorker('A', workerA);
      const pB = runWorker('B', workerB);
      // Both workers must be observed blocked on the allocation row lock;
      // otherwise the proof did not exercise contention and must fail.
      const waiters = await waitForLockWaiters(2);
      expect(barrier.arrived()).toBe(2);
      expect(waiters).toBeGreaterThanOrEqual(2);
      await gate.release();
      results = await Promise.all([pA, pB]);
    } catch (err) {
      await gate.abort();
      throw err;
    }

    const winners = results.filter((r) => !(r instanceof Error)) as ReservationOutcome[];
    const losers = results.filter((r) => r instanceof Error);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0]).toBeInstanceOf(InsufficientHeadroomError);
    expect((losers[0] as InsufficientHeadroomError).headroom).toBe(40n);
    expect(winners[0].dispatchAllowed).toBe(true);
    expect(winners[0].replayed).toBe(false);
    expect(dispatched).toHaveLength(1);

    // Read back from a third, independent connection.
    const observer = freshClient();
    const reserved = await observer.budgetReservation.findMany({ where: { allocationId } });
    expect(reserved).toHaveLength(1);
    expect(reserved[0].status).toBe('reserved');
    expect(reserved[0].idempotencyKey).toBe(`worker-${dispatched[0]}`);
    const a = await assertInvariant(allocationId, observer);
    expect(a.reservedExposure).toBe(60n);
    expect(await ledgerCount({ allocationId, entryType: 'reserved' })).toBe(1);

    // The DB CHECK is the last line: a raw over-commit is refused.
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE public.budget_allocations SET reserved_exposure = reserved_exposure + 60 WHERE id = $1::uuid`,
        allocationId,
      ),
    ).rejects.toThrow(/budget_allocations_invariant/);
    expect((await readAllocation(allocationId)).reservedExposure).toBe(60n);
  }, 60_000);

  it('1b. ungated race repeated 5 times: never more than one winner', async () => {
    for (let i = 0; i < 5; i += 1) {
      const allocationId = await newAllocation(100n);
      const cA = freshClient();
      const cB = freshClient();
      await cA.$queryRaw`SELECT 1`;
      await cB.$queryRaw`SELECT 1`;
      const barrier = createBarrier(2);
      const go = async (c: Client, key: string) => {
        await barrier.arrive();
        return new BudgetLedgerService().reserve(c, {
          allocationId,
          idempotencyKey: key,
          amount: 70n,
          ttlMs: LONG_TTL_MS,
          providerCapEnforced: true,
        });
      };
      const results = await Promise.all([go(cA, 'a'), go(cB, 'b')]);
      expect(results.filter((r) => !(r instanceof Error))).toHaveLength(1);
      expect(results.filter((r) => r instanceof InsufficientHeadroomError)).toHaveLength(1);
      const a = await assertInvariant(allocationId);
      expect(a.reservedExposure).toBe(70n);
    }
  }, 60_000);

  // -------------------------------------------------------------------------
  // 2. Completion, duplicate settlement, timeout, cancellation, recovery
  // -------------------------------------------------------------------------
  it('2a. completion and duplicate settlement: stored receipt replays, no double charge', async () => {
    const allocationId = await newAllocation(100n);
    const r = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'job-1',
      amount: 40n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(r.dispatchAllowed).toBe(true);

    const first = (await service.settle(prisma, {
      reservationId: r.reservation.id,
      settlementIdempotencyKey: 'settle-job-1',
      actualAmount: 30n,
    })) as SettlementOutcome;
    expect(first.replayed).toBe(false);
    const afterFirst = await assertInvariant(allocationId);
    expect(afterFirst.settledSpend).toBe(30n);
    expect(afterFirst.reservedExposure).toBe(0n);
    const ledgerAfterFirst = await ledgerCount({ allocationId });

    await sleep(20);
    const second = (await service.settle(prisma, {
      reservationId: r.reservation.id,
      settlementIdempotencyKey: 'settle-job-1',
      actualAmount: 30n,
    })) as SettlementOutcome;
    expect(second.replayed).toBe(true);
    expect(second.receipt).toEqual(first.receipt);
    const afterSecond = await assertInvariant(allocationId);
    expect(afterSecond.settledSpend).toBe(30n);
    expect(afterSecond.version).toBe(afterFirst.version);
    expect(await ledgerCount({ allocationId })).toBe(ledgerAfterFirst);

    // Same key, different amount; different key on a settled row.
    expect(
      await service.settle(prisma, {
        reservationId: r.reservation.id,
        settlementIdempotencyKey: 'settle-job-1',
        actualAmount: 31n,
      }),
    ).toBeInstanceOf(IdempotencyCollisionError);
    expect(
      await service.settle(prisma, {
        reservationId: r.reservation.id,
        settlementIdempotencyKey: 'settle-job-1-other',
        actualAmount: 30n,
      }),
    ).toBeInstanceOf(IdempotencyCollisionError);

    // The settlement key cannot settle a second reservation.
    const r2 = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'job-2',
      amount: 10n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(
      await service.settle(prisma, {
        reservationId: r2.reservation.id,
        settlementIdempotencyKey: 'settle-job-1',
        actualAmount: 5n,
      }),
    ).toBeInstanceOf(IdempotencyCollisionError);
    const final = await assertInvariant(allocationId);
    expect(final.settledSpend).toBe(30n);
    expect(final.reservedExposure).toBe(10n);
  }, 30_000);

  it('2b. timeout: lease lapse is judged by post-lock clock_timestamp() across a lock wait and keeps exposure', async () => {
    const allocationId = await newAllocation(100n);
    const r = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'lease-short',
      amount: 50n,
      ttlMs: 3_000,
      providerCapEnforced: true,
    })) as ReservationOutcome;

    // Before the lease passes, expire() is refused with zero writes.
    const early = await service.expire(prisma, r.reservation.id);
    expect(early).toBeInstanceOf(ReservationNotExpiredError);
    expect((await readAllocation(allocationId)).reservedExposure).toBe(50n);

    // Start expire() while still unexpired, block it on the allocation lock,
    // let the lease pass while it waits, then release.
    const gate = await holdAllocationLock(allocationId);
    let expirePromise: Promise<TransitionOutcome | Error>;
    try {
      expect(Date.now()).toBeLessThan(r.reservation.expiresAt.getTime());
      expirePromise = service.expire(prisma, r.reservation.id);
      expect(await waitForLockWaiters(1)).toBeGreaterThanOrEqual(1);
      const msLeft = r.reservation.expiresAt.getTime() - Date.now();
      expect(msLeft).toBeGreaterThan(0);
      await sleep(msLeft + 300);
      await gate.release();
    } catch (err) {
      await gate.abort();
      throw err;
    }
    const timedOut = (await expirePromise) as TransitionOutcome;
    expect(timedOut).not.toBeInstanceOf(Error);
    expect(timedOut.changed).toBe(true);
    // Outcome unknown: exposure is kept as unresolved, capacity is NOT freed.
    expect(timedOut.reservation.status).toBe('unresolved');
    let a = await assertInvariant(allocationId);
    expect(a.reservedExposure).toBe(0n);
    expect(a.unresolvedExposure).toBe(50n);
    expect(((await service.expire(prisma, r.reservation.id)) as TransitionOutcome).changed).toBe(false);

    // The job had dispatched inside its lease and settles late: accepted.
    const late = (await service.settle(prisma, {
      reservationId: r.reservation.id,
      settlementIdempotencyKey: 'late-settle',
      actualAmount: 40n,
    })) as SettlementOutcome;
    expect(late).not.toBeInstanceOf(Error);
    expect(late.replayed).toBe(false);
    a = await assertInvariant(allocationId);
    expect(a.unresolvedExposure).toBe(0n);
    expect(a.settledSpend).toBe(40n);
  }, 30_000);

  it('2b-ii. reserve() sweeps lapsed reservations under its lock into unresolved; explicit release after lapse is expired', async () => {
    const allocationId = await newAllocation(100n);
    const capped = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'capped-short',
      amount: 60n,
      ttlMs: 300,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    const uncapped = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'uncapped-short',
      amount: 30n,
      ttlMs: 300,
      providerCapEnforced: false,
    })) as ReservationOutcome;
    await sleep(600);

    // The sweep runs under the allocation lock: both lapsed reservations go to
    // unresolved, so only 10 is left.
    expect(
      await service.reserve(prisma, {
        allocationId,
        idempotencyKey: 'too-big-after-sweep',
        amount: 11n,
        ttlMs: LONG_TTL_MS,
        providerCapEnforced: true,
      }),
    ).toBeInstanceOf(InsufficientHeadroomError);
    for (const id of [capped.reservation.id, uncapped.reservation.id]) {
      const row = await prisma.budgetReservation.findUniqueOrThrow({ where: { id } });
      expect(row.status).toBe('unresolved');
    }
    let a = await assertInvariant(allocationId);
    expect(a.unresolvedExposure).toBe(90n);
    expect(a.reservedExposure).toBe(0n);

    // Provider confirms no charge for the capped one: capacity returns.
    await service.reconcile(prisma, { reservationId: capped.reservation.id, outcome: { kind: 'no_charge' } });
    const next = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'after-reconcile',
      amount: 70n,
      ttlMs: 300,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(next.dispatchAllowed).toBe(true);

    // An explicit no-dispatch release after the lease lapsed is `expired`,
    // frees capacity, and refuses any later settlement.
    await sleep(500);
    const rel = (await service.release(prisma, next.reservation.id)) as TransitionOutcome;
    expect(rel.reservation.status).toBe('expired');
    expect(
      await service.settle(prisma, {
        reservationId: next.reservation.id,
        settlementIdempotencyKey: 'after-expired',
        actualAmount: 1n,
      }),
    ).toBeInstanceOf(ReservationStateError);
    a = await assertInvariant(allocationId);
    expect(a.reservedExposure).toBe(0n);
    expect(a.unresolvedExposure).toBe(30n);
  }, 30_000);

  it('2e. two reservations racing to claim one settlement key: one settles, the other is a typed collision', async () => {
    const allocA = await newAllocation(100n);
    const allocB = await newAllocation(100n);
    const ra = (await service.reserve(prisma, {
      allocationId: allocA, idempotencyKey: 'ka', amount: 10n, ttlMs: LONG_TTL_MS, providerCapEnforced: true,
    })) as ReservationOutcome;
    const rb = (await service.reserve(prisma, {
      allocationId: allocB, idempotencyKey: 'kb', amount: 10n, ttlMs: LONG_TTL_MS, providerCapEnforced: true,
    })) as ReservationOutcome;
    const cA = freshClient();
    const cB = freshClient();
    await cA.$queryRaw`SELECT 1`;
    await cB.$queryRaw`SELECT 1`;
    const barrier = createBarrier(2);
    const go = async (c: Client, reservationId: string) => {
      await barrier.arrive();
      return new BudgetLedgerService().settle(c, {
        reservationId,
        settlementIdempotencyKey: 'shared-settlement-key',
        actualAmount: 7n,
      });
    };
    const results = await Promise.all([go(cA, ra.reservation.id), go(cB, rb.reservation.id)]);
    expect(results.filter((r) => !(r instanceof Error))).toHaveLength(1);
    expect(results.filter((r) => r instanceof IdempotencyCollisionError)).toHaveLength(1);
    const a = await assertInvariant(allocA);
    const b = await assertInvariant(allocB);
    expect(a.settledSpend + b.settledSpend).toBe(7n);
    expect(a.reservedExposure + b.reservedExposure).toBe(10n);
  }, 30_000);

  it('2c. cancellation: release frees capacity once; later settle and release of unresolved are refused', async () => {
    const allocationId = await newAllocation(100n);
    const r = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'to-cancel',
      amount: 80n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    const rel = (await service.release(prisma, r.reservation.id)) as TransitionOutcome;
    expect(rel.changed).toBe(true);
    expect(rel.reservation.status).toBe('released');
    const versionAfter = (await assertInvariant(allocationId)).version;
    const again = (await service.release(prisma, r.reservation.id)) as TransitionOutcome;
    expect(again.changed).toBe(false);
    expect((await readAllocation(allocationId)).version).toBe(versionAfter);
    expect(
      await service.settle(prisma, {
        reservationId: r.reservation.id,
        settlementIdempotencyKey: 'after-cancel',
        actualAmount: 1n,
      }),
    ).toBeInstanceOf(ReservationStateError);
    expect((await readAllocation(allocationId)).reservedExposure).toBe(0n);

    // Replaying the reserve key does not re-reserve the released row.
    const replay = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'to-cancel',
      amount: 80n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(replay.replayed).toBe(true);
    expect(replay.dispatchAllowed).toBe(false);
    expect((await assertInvariant(allocationId)).reservedExposure).toBe(0n);

    const u = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'to-unresolve',
      amount: 20n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: false,
    })) as ReservationOutcome;
    await service.markUnresolved(prisma, u.reservation.id);
    expect(await service.release(prisma, u.reservation.id)).toBeInstanceOf(ReservationStateError);
    expect((await assertInvariant(allocationId)).unresolvedExposure).toBe(20n);
  }, 30_000);

  it('2d. recovery: a fresh PrismaClient and service see committed state and replay without double reserve', async () => {
    const allocationId = await newAllocation(100n);
    const r = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'survive',
      amount: 45n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;

    const recovered = freshClient();
    const recoveredService = new BudgetLedgerService();
    const replay = (await recoveredService.reserve(recovered, {
      allocationId,
      idempotencyKey: 'survive',
      amount: 45n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(replay.replayed).toBe(true);
    expect(replay.reservation.id).toBe(r.reservation.id);
    expect(replay.dispatchAllowed).toBe(true);
    expect((await assertInvariant(allocationId, recovered)).reservedExposure).toBe(45n);
    expect(
      await recoveredService.reserve(recovered, {
        allocationId,
        idempotencyKey: 'survive',
        amount: 46n,
        ttlMs: LONG_TTL_MS,
        providerCapEnforced: true,
      }),
    ).toBeInstanceOf(IdempotencyCollisionError);

    const s = (await recoveredService.settle(recovered, {
      reservationId: r.reservation.id,
      settlementIdempotencyKey: 'survive-settle',
      actualAmount: 45n,
    })) as SettlementOutcome;
    expect(s.replayed).toBe(false);
    const a = await assertInvariant(allocationId);
    expect(a.settledSpend).toBe(45n);
    expect(a.reservedExposure).toBe(0n);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 3. Single-counted child allocation
  // -------------------------------------------------------------------------
  it('3. a child allocation is counted once in its parent; child spend debits only child headroom', async () => {
    const parentId = await newAllocation(1_000n);
    const childId = randomUUID();
    const child = await service.createChildAllocation(prisma, {
      parentAllocationId: parentId,
      id: childId,
      label: 'child-1',
      authorizedLimit: 400n,
    });
    expect(child).not.toBeInstanceOf(Error);
    const replay = await service.createChildAllocation(prisma, {
      parentAllocationId: parentId,
      id: childId,
      label: 'child-1',
      authorizedLimit: 400n,
    });
    expect((replay as { replayed: boolean }).replayed).toBe(true);
    expect(
      await service.createChildAllocation(prisma, {
        parentAllocationId: parentId,
        id: childId,
        label: 'child-1',
        authorizedLimit: 500n,
      }),
    ).toBeInstanceOf(IdempotencyCollisionError);
    let parent = await assertInvariant(parentId);
    expect(parent.childAllocated).toBe(400n);
    expect(await ledgerCount({ allocationId: parentId, entryType: 'child_allocated' })).toBe(1);

    // Child spend.
    const cr = (await service.reserve(prisma, {
      allocationId: childId,
      idempotencyKey: 'child-job',
      amount: 300n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    await service.settle(prisma, {
      reservationId: cr.reservation.id,
      settlementIdempotencyKey: 'child-job-settle',
      actualAmount: 250n,
    });
    expect(
      await service.reserve(prisma, {
        allocationId: childId,
        idempotencyKey: 'child-too-big',
        amount: 151n,
        ttlMs: LONG_TTL_MS,
        providerCapEnforced: true,
      }),
    ).toBeInstanceOf(InsufficientHeadroomError);
    parent = await assertInvariant(parentId);
    expect(parent.childAllocated).toBe(400n);
    expect(parent.settledSpend).toBe(0n);
    expect(parent.reservedExposure).toBe(0n);
    const childRow = await assertInvariant(childId);
    expect(childRow.settledSpend).toBe(250n);

    // Parent headroom is limit - child: 600 left, not 1000 and not 600-250.
    const pr = (await service.reserve(prisma, {
      allocationId: parentId,
      idempotencyKey: 'parent-job',
      amount: 600n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    expect(pr.dispatchAllowed).toBe(true);
    expect(
      await service.createChildAllocation(prisma, {
        parentAllocationId: parentId,
        id: randomUUID(),
        label: 'child-2',
        authorizedLimit: 1n,
      }),
    ).toBeInstanceOf(InsufficientHeadroomError);

    // Tree total: parent's own usage + child_allocated (which bounds all child
    // usage) never exceeds the parent limit.
    parent = await assertInvariant(parentId);
    expect(parent.childAllocated + parent.reservedExposure).toBe(1_000n);

    // The single count cannot be changed after the fact.
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE public.budget_allocations SET authorized_limit = 999 WHERE id = $1::uuid`,
        childId,
      ),
    ).rejects.toThrow(/immutable/);
  }, 30_000);

  it('3b. concurrent child creations under one parent never double-count or over-commit', async () => {
    const parentId = await newAllocation(500n);
    const cA = freshClient();
    const cB = freshClient();
    const barrier = createBarrier(2);
    const go = async (c: Client, label: string) => {
      await barrier.arrive();
      return new BudgetLedgerService().createChildAllocation(c, {
        parentAllocationId: parentId,
        id: randomUUID(),
        label,
        authorizedLimit: 300n,
      });
    };
    const results = await Promise.all([go(cA, 'race-a'), go(cB, 'race-b')]);
    expect(results.filter((r) => !(r instanceof Error))).toHaveLength(1);
    expect(results.filter((r) => r instanceof InsufficientHeadroomError)).toHaveLength(1);
    const parent = await assertInvariant(parentId);
    expect(parent.childAllocated).toBe(300n);
    expect(await prisma.budgetAllocation.count({ where: { parentAllocationId: parentId } })).toBe(1);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 4. Conservative unknown-charge exposure
  // -------------------------------------------------------------------------
  it('4. unknown/uncapped charges keep exposure until an authoritative outcome resolves them', async () => {
    const allocationId = await newAllocation(100n);
    const r = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'unknown',
      amount: 50n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: false,
    })) as ReservationOutcome;
    expect(r.reservation.providerCapEnforced).toBe(false);

    // A claimed overrun is refused with zero writes, never silently capped.
    const versionBefore = (await readAllocation(allocationId)).version;
    expect(
      await service.settle(prisma, {
        reservationId: r.reservation.id,
        settlementIdempotencyKey: 'overrun',
        actualAmount: 60n,
      }),
    ).toBeInstanceOf(SettlementExceedsReservationError);
    expect((await readAllocation(allocationId)).version).toBe(versionBefore);

    const mu = (await service.markUnresolved(prisma, r.reservation.id)) as TransitionOutcome;
    expect(mu.reservation.status).toBe('unresolved');
    let a = await assertInvariant(allocationId);
    expect(a.reservedExposure).toBe(0n);
    expect(a.unresolvedExposure).toBe(50n);

    // Capacity is NOT freed: release, expire and a second markUnresolved do nothing.
    expect(await service.release(prisma, r.reservation.id)).toBeInstanceOf(ReservationStateError);
    expect(((await service.expire(prisma, r.reservation.id)) as TransitionOutcome).changed).toBe(false);
    expect(((await service.markUnresolved(prisma, r.reservation.id)) as TransitionOutcome).changed).toBe(false);
    expect(
      await service.reserve(prisma, {
        allocationId,
        idempotencyKey: 'blocked-by-unknown',
        amount: 51n,
        ttlMs: LONG_TTL_MS,
        providerCapEnforced: true,
      }),
    ).toBeInstanceOf(InsufficientHeadroomError);
    a = await assertInvariant(allocationId);
    expect(a.unresolvedExposure).toBe(50n);

    // Reconciliation with the provider's authoritative charge resolves it.
    const rec = (await service.reconcile(prisma, {
      reservationId: r.reservation.id,
      outcome: { kind: 'charged', settlementIdempotencyKey: 'unknown-final', actualAmount: 45n },
    })) as SettlementOutcome;
    expect(rec.replayed).toBe(false);
    a = await assertInvariant(allocationId);
    expect(a.unresolvedExposure).toBe(0n);
    expect(a.settledSpend).toBe(45n);
    expect(await ledgerCount({ allocationId, entryType: 'unresolved_settled' })).toBe(1);

    // A provider-confirmed "no charge" frees an unresolved reservation.
    const r2 = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'unknown-2',
      amount: 20n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: false,
    })) as ReservationOutcome;
    await service.markUnresolved(prisma, r2.reservation.id);
    const nc = (await service.reconcile(prisma, {
      reservationId: r2.reservation.id,
      outcome: { kind: 'no_charge' },
    })) as TransitionOutcome;
    expect(nc.reservation.status).toBe('released');
    a = await assertInvariant(allocationId);
    expect(a.unresolvedExposure).toBe(0n);
    expect(a.settledSpend).toBe(45n);
  }, 30_000);

  // -------------------------------------------------------------------------
  // 5. Lost settlement acknowledgement + repeated reconciliation
  // -------------------------------------------------------------------------
  it('5. lost settlement ack then repeated reconciliation: one charge, other worker capacity untouched', async () => {
    const allocationId = await newAllocation(100n);
    const w1 = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'w1',
      amount: 40n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    const w2 = (await service.reserve(prisma, {
      allocationId,
      idempotencyKey: 'w2',
      amount: 50n,
      ttlMs: LONG_TTL_MS,
      providerCapEnforced: true,
    })) as ReservationOutcome;
    const w2Before = await prisma.budgetReservation.findUniqueOrThrow({ where: { id: w2.reservation.id } });

    // Inject the lost acknowledgement: the transaction commits, the caller
    // never learns it.
    const lostAckClient: TransactionalClient = {
      $transaction: async (fn, options) => {
        await prisma.$transaction(fn, options);
        throw new Error('injected: settlement acknowledgement lost after commit');
      },
    };
    await expect(
      service.settle(lostAckClient, {
        reservationId: w1.reservation.id,
        settlementIdempotencyKey: 'w1-settle',
        actualAmount: 35n,
      }),
    ).rejects.toThrow(/acknowledgement lost/);
    let a = await assertInvariant(allocationId);
    expect(a.settledSpend).toBe(35n);
    expect(a.reservedExposure).toBe(50n);
    const versionAfterCommit = a.version;

    // The worker restarts (fresh client + service) and reconciles twice
    // sequentially, then twice concurrently.
    const restarted = freshClient();
    const restartedService = new BudgetLedgerService();
    const reconcileOnce = () =>
      restartedService.reconcile(restarted, {
        reservationId: w1.reservation.id,
        outcome: { kind: 'charged', settlementIdempotencyKey: 'w1-settle', actualAmount: 35n },
      });
    const seq1 = (await reconcileOnce()) as SettlementOutcome;
    const seq2 = (await reconcileOnce()) as SettlementOutcome;
    const [par1, par2] = (await Promise.all([reconcileOnce(), reconcileOnce()])) as SettlementOutcome[];
    for (const out of [seq1, seq2, par1, par2]) {
      expect(out).not.toBeInstanceOf(Error);
      expect(out.replayed).toBe(true);
      expect(out.receipt.settledAmount).toBe(35n);
      expect(out.receipt).toEqual(seq1.receipt);
    }

    a = await assertInvariant(allocationId);
    expect(a.settledSpend).toBe(35n);
    expect(a.version).toBe(versionAfterCommit);
    expect(await ledgerCount({ reservationId: w1.reservation.id, entryType: 'settled' })).toBe(1);

    // Worker 2's reserved capacity is exactly as it was.
    expect(a.reservedExposure).toBe(50n);
    const w2After = await prisma.budgetReservation.findUniqueOrThrow({ where: { id: w2.reservation.id } });
    expect(w2After).toEqual(w2Before);

    // A "no charge" reconciliation cannot undo the committed settlement.
    const nc = (await restartedService.reconcile(restarted, {
      reservationId: w1.reservation.id,
      outcome: { kind: 'no_charge' },
    })) as TransitionOutcome;
    expect(nc.changed).toBe(false);
    expect((await assertInvariant(allocationId)).settledSpend).toBe(35n);

    // Worker 2 completes normally afterwards.
    const s2 = (await service.settle(prisma, {
      reservationId: w2.reservation.id,
      settlementIdempotencyKey: 'w2-settle',
      actualAmount: 50n,
    })) as SettlementOutcome;
    expect(s2.replayed).toBe(false);
    a = await assertInvariant(allocationId);
    expect(a.settledSpend).toBe(85n);
    expect(a.reservedExposure).toBe(0n);

    // The ledger is append-only.
    await expect(
      prisma.$executeRawUnsafe(
        `UPDATE public.budget_ledger_entries SET amount = 0 WHERE allocation_id = $1::uuid`,
        allocationId,
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      prisma.$executeRawUnsafe(
        `DELETE FROM public.budget_ledger_entries WHERE allocation_id = $1::uuid`,
        allocationId,
      ),
    ).rejects.toThrow(/append-only/);
  }, 30_000);
});
