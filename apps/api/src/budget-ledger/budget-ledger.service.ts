// R2.5 (Arcana-Brain C334): authoritative concurrent reservation ledger.
//
// Invariant, enforced by DB CHECK budget_allocations_invariant on every row:
//   child_allocated + settled_spend + reserved_exposure + unresolved_exposure
//     <= authorized_limit
//
// Concurrency discipline (every mutating operation):
//   1. Lock order is parent allocation -> child allocation -> reservation.
//      Reservation operations read allocation_id unlocked, lock the allocation
//      FOR UPDATE, then lock the reservation FOR UPDATE and re-read its status.
//   2. The clock is PostgreSQL clock_timestamp(), read in a SEPARATE statement
//      after the FOR UPDATE returns. now() is transaction-start time and a
//      select-list clock_timestamp() may be evaluated before the lock wait, so
//      neither would see time that passed while the row lock was contended.
//   3. Every transition is guarded on the status re-read under the lock, so a
//      repeat is a typed no-op or a stored-receipt replay, never a second write.
//   4. A reservation may dispatch only after reserve() resolves: the outcome's
//      dispatchAllowed flag is computed after the transaction committed.
//
// Conservative rules (interpretations of C334 section 2 recorded here):
//   - settle() never charges above the reserved upper bound. An overrun is
//     refused with zero writes; the caller records it with markUnresolved().
//   - A lease timeout never frees capacity by itself. expire() (and the
//     reserve() sweep) move a lapsed reservation to `unresolved` and keep its
//     exposure, whatever provider_cap_enforced says: a dispatched job may
//     have been charged inside its lease and settle late. The late settle is
//     then accepted from `unresolved`.
//   - Capacity is freed only by an explicit no-charge assertion: release()
//     (status `released`, or `expired` when the lease had already lapsed) or
//     reconcile({ kind: 'no_charge' }).
//   - provider_cap_enforced records whether the provider enforces the
//     reserved upper bound; it is stored evidence, not a licence to free
//     exposure early.
//   - A settlement after `expired` or `released` is refused: those states
//     were reached by an explicit assertion that no charge can arrive.
//   - release() never touches an `unresolved` reservation; only settle() or
//     reconcile() with an authoritative provider outcome resolves it.
//
// No NestJS module, no controller, no runtime wiring (like result-authority).

import { randomUUID } from 'node:crypto';

import type { TransactionalClient } from '../execution-authority/execution-authority.service.js';
import {
  AllocationNotFoundError,
  IdempotencyCollisionError,
  InsufficientHeadroomError,
  InvalidBudgetInputError,
  ReservationNotExpiredError,
  ReservationNotFoundError,
  ReservationStateError,
  SettlementExceedsReservationError,
} from './budget-ledger.errors.js';
import type {
  AllocationOutcome,
  AllocationSnapshot,
  CreateAllocationInput,
  CreateChildAllocationInput,
  LedgerEntryType,
  ReconcileInput,
  ReservationOutcome,
  ReservationSnapshot,
  ReservationStatus,
  ReserveInput,
  SettleInput,
  SettlementOutcome,
  SettlementReceipt,
  TransitionOutcome,
} from './budget-ledger.types.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismaTx = any;

const TX_OPTS = {
  maxWait: 10_000,
  timeout: 30_000,
  isolationLevel: 'ReadCommitted' as const,
};

const MAX_KEY_LENGTH = 256;

interface AllocationRow {
  id: string;
  parent_allocation_id: string | null;
  label: string;
  authorized_limit: bigint;
  child_allocated: bigint;
  settled_spend: bigint;
  reserved_exposure: bigint;
  unresolved_exposure: bigint;
  version: number;
}

interface ReservationRow {
  id: string;
  allocation_id: string;
  idempotency_key: string;
  reserved_amount: bigint;
  status: string;
  provider_cap_enforced: boolean;
  expires_at: Date;
  settlement_idempotency_key: string | null;
  settled_amount: bigint | null;
  settled_at: Date | null;
  resolved_at: Date | null;
}

/** Thrown inside a transaction to roll it back and surface a typed refusal. */
class RollbackWith extends Error {
  constructor(public readonly outcome: Error) {
    super(outcome.message);
    this.name = 'RollbackWith';
  }
}

export class BudgetLedgerService {
  constructor(
    private readonly generateId: () => string = () => randomUUID(),
  ) {}

  // -------------------------------------------------------------------------
  // Allocations
  // -------------------------------------------------------------------------

  /** Create a root allocation. A repeat with the same id and limit replays. */
  async createAllocation(
    prisma: TransactionalClient,
    input: CreateAllocationInput,
  ): Promise<AllocationOutcome | Error> {
    const invalid = validateAllocationInput(input);
    if (invalid) return invalid;
    return this.run(prisma, async (tx) => {
      const existing = await lockAllocation(tx, input.id);
      if (existing) {
        return replayAllocation(existing, null, input);
      }
      const now = await postLockNow(tx);
      await tx.$executeRaw`
        INSERT INTO public.budget_allocations
          (id, parent_allocation_id, label, authorized_limit, created_at, updated_at)
        VALUES (${input.id}::uuid, NULL, ${input.label}, ${input.authorizedLimit}::bigint,
                ${now}::timestamptz, ${now}::timestamptz)
      `;
      await this.appendLedger(tx, input.id, null, 'allocation_created', input.authorizedLimit, 1, now);
      const created = await lockAllocation(tx, input.id);
      return { allocation: toAllocation(created as AllocationRow), replayed: false };
    });
  }

  /**
   * Create a child allocation counted exactly once inside its parent:
   * parent.child_allocated += child.authorized_limit, under a parent-first
   * lock. The child's own spend debits only the child's headroom.
   */
  async createChildAllocation(
    prisma: TransactionalClient,
    input: CreateChildAllocationInput,
  ): Promise<AllocationOutcome | Error> {
    const invalid = validateAllocationInput(input);
    if (invalid) return invalid;
    if (input.parentAllocationId === input.id) {
      return new InvalidBudgetInputError('parentAllocationId', 'an allocation cannot be its own parent');
    }
    return this.run(prisma, async (tx) => {
      // Parent first, then child: the fixed lock order for every operation
      // that touches both rows.
      const parent = await lockAllocation(tx, input.parentAllocationId);
      if (!parent) return new AllocationNotFoundError(input.parentAllocationId);
      const existing = await lockAllocation(tx, input.id);
      if (existing) {
        return replayAllocation(existing, input.parentAllocationId, input);
      }
      const now = await postLockNow(tx);
      const headroom = headroomOf(parent);
      if (input.authorizedLimit > headroom) {
        return new InsufficientHeadroomError(parent.id, input.authorizedLimit, headroom);
      }
      const parentVersion = await bumpAllocation(tx, parent.id, now, {
        childAllocated: input.authorizedLimit,
      });
      await tx.$executeRaw`
        INSERT INTO public.budget_allocations
          (id, parent_allocation_id, label, authorized_limit, created_at, updated_at)
        VALUES (${input.id}::uuid, ${parent.id}::uuid, ${input.label},
                ${input.authorizedLimit}::bigint, ${now}::timestamptz, ${now}::timestamptz)
      `;
      await this.appendLedger(tx, parent.id, null, 'child_allocated', input.authorizedLimit, parentVersion, now);
      await this.appendLedger(tx, input.id, null, 'allocation_created', input.authorizedLimit, 1, now);
      const created = await lockAllocation(tx, input.id);
      return { allocation: toAllocation(created as AllocationRow), replayed: false };
    });
  }

  async getAllocation(
    prisma: TransactionalClient,
    allocationId: string,
  ): Promise<AllocationSnapshot | null> {
    return prisma.$transaction(async (tx: PrismaTx) => {
      const rows = (await tx.$queryRaw`
        SELECT * FROM public.budget_allocations WHERE id = ${allocationId}::uuid
      `) as AllocationRow[];
      return rows.length ? toAllocation(rows[0]) : null;
    }, TX_OPTS);
  }

  // -------------------------------------------------------------------------
  // Reserve
  // -------------------------------------------------------------------------

  /**
   * Atomically commit a reservation against an allocation. Concurrent callers
   * serialize on the allocation row lock; whoever finds insufficient headroom
   * after the lock is refused. Dispatch only when the resolved outcome says
   * dispatchAllowed.
   */
  async reserve(
    prisma: TransactionalClient,
    input: ReserveInput,
  ): Promise<ReservationOutcome | Error> {
    if (typeof input.amount !== 'bigint' || input.amount <= 0n) {
      return new InvalidBudgetInputError('amount', 'must be a positive bigint');
    }
    if (!Number.isInteger(input.ttlMs) || input.ttlMs <= 0) {
      return new InvalidBudgetInputError('ttlMs', 'must be a positive integer');
    }
    const keyError = validateKey('idempotencyKey', input.idempotencyKey);
    if (keyError) return keyError;

    const outcome = await this.run(prisma, async (tx) => {
      const allocation = await lockAllocation(tx, input.allocationId);
      if (!allocation) return new AllocationNotFoundError(input.allocationId);
      const now = await postLockNow(tx);

      // Post-lock expiry sweep: reservations whose lease passed while this
      // caller waited for the lock are expired under the same rules as
      // expire(), before headroom is computed.
      const due = (await tx.$queryRaw`
        SELECT * FROM public.budget_reservations
         WHERE allocation_id = ${allocation.id}::uuid
           AND status = 'reserved'
           AND expires_at <= ${now}::timestamptz
         ORDER BY id
           FOR UPDATE
      `) as ReservationRow[];
      for (const row of due) {
        await this.applyExpiry(tx, row, now);
      }

      const existingRows = (await tx.$queryRaw`
        SELECT * FROM public.budget_reservations
         WHERE allocation_id = ${allocation.id}::uuid
           AND idempotency_key = ${input.idempotencyKey}
           FOR UPDATE
      `) as ReservationRow[];
      if (existingRows.length > 0) {
        const existing = existingRows[0];
        if (
          existing.reserved_amount !== input.amount ||
          existing.provider_cap_enforced !== input.providerCapEnforced
        ) {
          return new IdempotencyCollisionError(
            'reservation idempotency_key',
            'the key is already bound to a different amount or cap flag',
          );
        }
        const current = await lockAllocation(tx, allocation.id);
        return {
          reservation: toReservation(existing),
          allocation: toAllocation(current as AllocationRow),
          replayed: true,
        };
      }

      const fresh = (await lockAllocation(tx, allocation.id)) as AllocationRow;
      const headroom = headroomOf(fresh);
      if (input.amount > headroom) {
        return new InsufficientHeadroomError(fresh.id, input.amount, headroom);
      }

      const reservationId = input.reservationId ?? this.generateId();
      const expiresAt = new Date(now.getTime() + input.ttlMs);
      await tx.$executeRaw`
        INSERT INTO public.budget_reservations
          (id, allocation_id, idempotency_key, reserved_amount, status,
           provider_cap_enforced, expires_at, created_at, updated_at)
        VALUES (${reservationId}::uuid, ${fresh.id}::uuid, ${input.idempotencyKey},
                ${input.amount}::bigint, 'reserved', ${input.providerCapEnforced},
                ${expiresAt}::timestamptz, ${now}::timestamptz, ${now}::timestamptz)
      `;
      const version = await bumpAllocation(tx, fresh.id, now, {
        reservedExposure: input.amount,
      });
      await this.appendLedger(tx, fresh.id, reservationId, 'reserved', input.amount, version, now);
      const reservation = (await lockReservation(tx, reservationId)) as ReservationRow;
      const after = (await lockAllocation(tx, fresh.id)) as AllocationRow;
      return {
        reservation: toReservation(reservation),
        allocation: toAllocation(after),
        replayed: false,
      };
    });

    if (outcome instanceof Error) return outcome;
    const committed = outcome as Omit<ReservationOutcome, 'dispatchAllowed'>;
    // Reached only after the transaction committed.
    return {
      ...committed,
      dispatchAllowed: committed.reservation.status === 'reserved',
    };
  }

  // -------------------------------------------------------------------------
  // Settle / reconcile
  // -------------------------------------------------------------------------

  /**
   * Settle a reservation with the provider's actual charge. Idempotent by
   * settlement key: a repeat on an already-settled row returns the stored
   * receipt with zero writes.
   */
  async settle(
    prisma: TransactionalClient,
    input: SettleInput,
  ): Promise<SettlementOutcome | Error> {
    if (typeof input.actualAmount !== 'bigint' || input.actualAmount < 0n) {
      return new InvalidBudgetInputError('actualAmount', 'must be a non-negative bigint');
    }
    const keyError = validateKey('settlementIdempotencyKey', input.settlementIdempotencyKey);
    if (keyError) return keyError;
    return this.runSettlementSafe(prisma, (tx) => this.settleInTransaction(tx, input));
  }

  /**
   * Reconcile after a lost settlement acknowledgement or an unresolved
   * outcome, using the authoritative provider outcome. Safe to repeat: an
   * already-applied settlement key replays its stored receipt; another
   * reservation's capacity is never read or written.
   */
  async reconcile(
    prisma: TransactionalClient,
    input: ReconcileInput,
  ): Promise<SettlementOutcome | TransitionOutcome | Error> {
    if (input.outcome.kind === 'charged') {
      return this.settle(prisma, {
        reservationId: input.reservationId,
        settlementIdempotencyKey: input.outcome.settlementIdempotencyKey,
        actualAmount: input.outcome.actualAmount,
      });
    }
    // Authoritative "no charge": free the exposure of a reserved or
    // unresolved reservation. Terminal states are a no-op.
    return this.transition(prisma, input.reservationId, 'reconcile(no_charge)', async (tx, row, now) => {
      if (row.status === 'reserved') {
        return this.moveTo(tx, row, now, 'released', { reservedExposure: -row.reserved_amount }, 'released');
      }
      if (row.status === 'unresolved') {
        return this.moveTo(tx, row, now, 'released', { unresolvedExposure: -row.reserved_amount }, 'unresolved_released');
      }
      return { reservation: toReservation(row), changed: false };
    });
  }

  // -------------------------------------------------------------------------
  // Release / expire / markUnresolved
  // -------------------------------------------------------------------------

  /**
   * Release (cancel) a reservation that never dispatched: the caller asserts
   * no charge can arrive. Frees its capacity. The status is `released`, or
   * `expired` when post-lock clock_timestamp() is already past the lease.
   * Refused on `unresolved`; a no-op on an already released/expired row.
   */
  async release(
    prisma: TransactionalClient,
    reservationId: string,
  ): Promise<TransitionOutcome | Error> {
    return this.transition(prisma, reservationId, 'release', async (tx, row, now) => {
      if (row.status === 'reserved') {
        const lapsed = now.getTime() >= new Date(row.expires_at).getTime();
        return lapsed
          ? this.moveTo(tx, row, now, 'expired', { reservedExposure: -row.reserved_amount }, 'expired')
          : this.moveTo(tx, row, now, 'released', { reservedExposure: -row.reserved_amount }, 'released');
      }
      if (row.status === 'released' || row.status === 'expired') {
        return { reservation: toReservation(row), changed: false };
      }
      return new ReservationStateError(row.id, row.status, 'release');
    });
  }

  /**
   * Time out a reservation whose lease has passed, judged by post-lock
   * clock_timestamp(). The outcome is unknown, so it moves to `unresolved`
   * and keeps its exposure until settle()/reconcile() resolves it.
   */
  async expire(
    prisma: TransactionalClient,
    reservationId: string,
  ): Promise<TransitionOutcome | Error> {
    return this.transition(prisma, reservationId, 'expire', async (tx, row, now) => {
      if (row.status !== 'reserved') {
        return { reservation: toReservation(row), changed: false };
      }
      if (now.getTime() < new Date(row.expires_at).getTime()) {
        return new ReservationNotExpiredError(row.id, new Date(row.expires_at), now);
      }
      return this.applyExpiry(tx, row, now);
    });
  }

  /**
   * Record an ambiguous or uncapped outcome: move the reserved amount into
   * unresolved_exposure. Never frees capacity.
   */
  async markUnresolved(
    prisma: TransactionalClient,
    reservationId: string,
  ): Promise<TransitionOutcome | Error> {
    return this.transition(prisma, reservationId, 'markUnresolved', async (tx, row, now) => {
      if (row.status === 'reserved') {
        return this.moveTo(
          tx,
          row,
          now,
          'unresolved',
          { reservedExposure: -row.reserved_amount, unresolvedExposure: row.reserved_amount },
          'unresolved',
        );
      }
      if (row.status === 'unresolved') {
        return { reservation: toReservation(row), changed: false };
      }
      return new ReservationStateError(row.id, row.status, 'markUnresolved');
    });
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private async settleInTransaction(
    tx: PrismaTx,
    input: SettleInput,
  ): Promise<SettlementOutcome | Error> {
    const locked = await lockReservationWithAllocation(tx, input.reservationId);
    if (locked instanceof Error) return locked;
    const { row } = locked;
    const now = await postLockNow(tx);

    if (row.status === 'settled') {
      if (
        row.settlement_idempotency_key === input.settlementIdempotencyKey &&
        row.settled_amount === input.actualAmount
      ) {
        return { receipt: toReceipt(row), replayed: true };
      }
      return new IdempotencyCollisionError(
        'settlement',
        'the reservation is already settled under a different key or amount',
      );
    }

    const otherRows = (await tx.$queryRaw`
      SELECT id FROM public.budget_reservations
       WHERE settlement_idempotency_key = ${input.settlementIdempotencyKey}
         AND id <> ${row.id}::uuid
    `) as Array<{ id: string }>;
    if (otherRows.length > 0) {
      return new IdempotencyCollisionError(
        'settlement_idempotency_key',
        'the key already settled a different reservation',
      );
    }

    if (row.status !== 'reserved' && row.status !== 'unresolved') {
      return new ReservationStateError(row.id, row.status, 'settle');
    }
    if (input.actualAmount > row.reserved_amount) {
      return new SettlementExceedsReservationError(row.id, row.reserved_amount, input.actualAmount);
    }

    const fromUnresolved = row.status === 'unresolved';
    const updated = (await tx.$queryRaw`
      UPDATE public.budget_reservations
         SET status = 'settled',
             settlement_idempotency_key = ${input.settlementIdempotencyKey},
             settled_amount = ${input.actualAmount}::bigint,
             settled_at = ${now}::timestamptz,
             resolved_at = ${now}::timestamptz,
             updated_at = ${now}::timestamptz
       WHERE id = ${row.id}::uuid AND status = ${row.status}
      RETURNING *
    `) as ReservationRow[];
    const version = await bumpAllocation(
      tx,
      row.allocation_id,
      now,
      fromUnresolved
        ? { settledSpend: input.actualAmount, unresolvedExposure: -row.reserved_amount }
        : { settledSpend: input.actualAmount, reservedExposure: -row.reserved_amount },
    );
    await this.appendLedger(
      tx,
      row.allocation_id,
      row.id,
      fromUnresolved ? 'unresolved_settled' : 'settled',
      input.actualAmount,
      version,
      now,
    );
    return { receipt: toReceipt(updated[0]), replayed: false };
  }

  private async applyExpiry(
    tx: PrismaTx,
    row: ReservationRow,
    now: Date,
  ): Promise<TransitionOutcome> {
    return this.moveTo(
      tx,
      row,
      now,
      'unresolved',
      { reservedExposure: -row.reserved_amount, unresolvedExposure: row.reserved_amount },
      'unresolved',
    );
  }

  private async moveTo(
    tx: PrismaTx,
    row: ReservationRow,
    now: Date,
    status: ReservationStatus,
    delta: AllocationDelta,
    entryType: LedgerEntryType,
  ): Promise<TransitionOutcome> {
    const resolvedAt = status === 'unresolved' ? null : now;
    const updated = (await tx.$queryRaw`
      UPDATE public.budget_reservations
         SET status = ${status},
             resolved_at = ${resolvedAt}::timestamptz,
             updated_at = ${now}::timestamptz
       WHERE id = ${row.id}::uuid AND status = ${row.status}
      RETURNING *
    `) as ReservationRow[];
    if (updated.length !== 1) {
      // Unreachable under the row lock; fail closed rather than double-apply.
      throw new Error(`reservation ${row.id} changed under its row lock`);
    }
    const version = await bumpAllocation(tx, row.allocation_id, now, delta);
    await this.appendLedger(tx, row.allocation_id, row.id, entryType, row.reserved_amount, version, now);
    return { reservation: toReservation(updated[0]), changed: true };
  }

  private async transition(
    prisma: TransactionalClient,
    reservationId: string,
    _operation: string,
    apply: (tx: PrismaTx, row: ReservationRow, now: Date) => Promise<TransitionOutcome | Error>,
  ): Promise<TransitionOutcome | Error> {
    return this.run(prisma, async (tx) => {
      const locked = await lockReservationWithAllocation(tx, reservationId);
      if (locked instanceof Error) return locked;
      const now = await postLockNow(tx);
      return apply(tx, locked.row, now);
    });
  }

  private async appendLedger(
    tx: PrismaTx,
    allocationId: string,
    reservationId: string | null,
    entryType: LedgerEntryType,
    amount: bigint,
    allocationVersion: number,
    now: Date,
  ): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO public.budget_ledger_entries
        (id, allocation_id, reservation_id, entry_type, amount, allocation_version, created_at)
      VALUES (${this.generateId()}::uuid, ${allocationId}::uuid, ${reservationId}::uuid,
              ${entryType}, ${amount}::bigint, ${allocationVersion}, ${now}::timestamptz)
    `;
  }

  /**
   * Run `body` in one READ COMMITTED transaction. A typed refusal returned by
   * `body` rolls the transaction back, so a refused operation leaves zero rows.
   * InsufficientHeadroomError is the one refusal that commits: every path that
   * returns it has written nothing except, in reserve(), the post-lock expiry
   * sweep of already-due reservations, which is a valid fact in its own right
   * and must not be lost because the new reservation did not fit.
   */
  private async run<T>(
    prisma: TransactionalClient,
    body: (tx: PrismaTx) => Promise<T | Error>,
  ): Promise<T | Error> {
    try {
      return await prisma.$transaction(async (tx: PrismaTx) => {
        const result = await body(tx);
        if (result instanceof Error && !(result instanceof InsufficientHeadroomError)) {
          throw new RollbackWith(result);
        }
        return result;
      }, TX_OPTS);
    } catch (err) {
      if (err instanceof RollbackWith) return err.outcome;
      throw err;
    }
  }

  private async runSettlementSafe(
    prisma: TransactionalClient,
    body: (tx: PrismaTx) => Promise<SettlementOutcome | Error>,
  ): Promise<SettlementOutcome | Error> {
    try {
      return await this.run(prisma, body);
    } catch (err) {
      // Two different reservations racing to claim one settlement key: the
      // UNIQUE constraint is the arbiter; the loser rolled back entirely.
      if (isConstraintViolation(err, 'budget_reservations_settlement_idempotency_key')) {
        return new IdempotencyCollisionError(
          'settlement_idempotency_key',
          'the key was concurrently used to settle a different reservation',
        );
      }
      throw err;
    }
  }
}

// ---------------------------------------------------------------------------
// SQL helpers
// ---------------------------------------------------------------------------

interface AllocationDelta {
  childAllocated?: bigint;
  settledSpend?: bigint;
  reservedExposure?: bigint;
  unresolvedExposure?: bigint;
}

/** Read clock_timestamp() in its own statement, after the row locks are held. */
async function postLockNow(tx: PrismaTx): Promise<Date> {
  const rows = (await tx.$queryRaw`SELECT clock_timestamp() AS now`) as Array<{ now: Date }>;
  return new Date(rows[0].now);
}

async function lockAllocation(tx: PrismaTx, id: string): Promise<AllocationRow | null> {
  const rows = (await tx.$queryRaw`
    SELECT * FROM public.budget_allocations WHERE id = ${id}::uuid FOR UPDATE
  `) as AllocationRow[];
  return rows.length ? rows[0] : null;
}

async function lockReservation(tx: PrismaTx, id: string): Promise<ReservationRow | null> {
  const rows = (await tx.$queryRaw`
    SELECT * FROM public.budget_reservations WHERE id = ${id}::uuid FOR UPDATE
  `) as ReservationRow[];
  return rows.length ? rows[0] : null;
}

/** Allocation first, then reservation; the reservation is re-read under lock. */
async function lockReservationWithAllocation(
  tx: PrismaTx,
  reservationId: string,
): Promise<{ row: ReservationRow; allocation: AllocationRow } | Error> {
  const peek = (await tx.$queryRaw`
    SELECT allocation_id FROM public.budget_reservations WHERE id = ${reservationId}::uuid
  `) as Array<{ allocation_id: string }>;
  if (peek.length === 0) return new ReservationNotFoundError(reservationId);
  const allocation = await lockAllocation(tx, peek[0].allocation_id);
  if (!allocation) return new AllocationNotFoundError(peek[0].allocation_id);
  const row = await lockReservation(tx, reservationId);
  if (!row) return new ReservationNotFoundError(reservationId);
  return { row, allocation };
}

/** Apply a delta to an allocation and return its new version. The DB CHECK is the final arbiter of the invariant. */
async function bumpAllocation(
  tx: PrismaTx,
  allocationId: string,
  now: Date,
  delta: AllocationDelta,
): Promise<number> {
  const rows = (await tx.$queryRaw`
    UPDATE public.budget_allocations
       SET child_allocated     = child_allocated     + ${delta.childAllocated ?? 0n}::bigint,
           settled_spend       = settled_spend       + ${delta.settledSpend ?? 0n}::bigint,
           reserved_exposure   = reserved_exposure   + ${delta.reservedExposure ?? 0n}::bigint,
           unresolved_exposure = unresolved_exposure + ${delta.unresolvedExposure ?? 0n}::bigint,
           version             = version + 1,
           updated_at          = ${now}::timestamptz
     WHERE id = ${allocationId}::uuid
    RETURNING version
  `) as Array<{ version: number }>;
  return Number(rows[0].version);
}

function headroomOf(a: AllocationRow): bigint {
  return (
    BigInt(a.authorized_limit) -
    BigInt(a.child_allocated) -
    BigInt(a.settled_spend) -
    BigInt(a.reserved_exposure) -
    BigInt(a.unresolved_exposure)
  );
}

function replayAllocation(
  existing: AllocationRow,
  expectedParent: string | null,
  input: CreateAllocationInput,
): AllocationOutcome | Error {
  if (
    BigInt(existing.authorized_limit) !== input.authorizedLimit ||
    (existing.parent_allocation_id ?? null) !== expectedParent ||
    existing.label !== input.label
  ) {
    return new IdempotencyCollisionError(
      'allocation id',
      'the id already names an allocation with a different limit, parent or label',
    );
  }
  return { allocation: toAllocation(existing), replayed: true };
}

function validateAllocationInput(input: CreateAllocationInput): Error | null {
  if (typeof input.authorizedLimit !== 'bigint' || input.authorizedLimit < 0n) {
    return new InvalidBudgetInputError('authorizedLimit', 'must be a non-negative bigint');
  }
  return validateKey('label', input.label);
}

function validateKey(field: string, value: string): Error | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH) {
    return new InvalidBudgetInputError(field, `must be a non-empty string of at most ${MAX_KEY_LENGTH} characters`);
  }
  return null;
}

function isConstraintViolation(err: unknown, constraint: string): boolean {
  if (err === null || typeof err !== 'object') return false;
  const candidate = err as { code?: string; message?: string; meta?: unknown };
  const haystack = `${candidate.code ?? ''} ${candidate.message ?? ''} ${safeJson(candidate.meta)}`;
  return haystack.includes(constraint);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

function toAllocation(row: AllocationRow): AllocationSnapshot {
  return {
    id: row.id,
    parentAllocationId: row.parent_allocation_id ?? null,
    label: row.label,
    authorizedLimit: BigInt(row.authorized_limit),
    childAllocated: BigInt(row.child_allocated),
    settledSpend: BigInt(row.settled_spend),
    reservedExposure: BigInt(row.reserved_exposure),
    unresolvedExposure: BigInt(row.unresolved_exposure),
    version: Number(row.version),
  };
}

function toReservation(row: ReservationRow): ReservationSnapshot {
  return {
    id: row.id,
    allocationId: row.allocation_id,
    idempotencyKey: row.idempotency_key,
    reservedAmount: BigInt(row.reserved_amount),
    status: row.status as ReservationStatus,
    providerCapEnforced: row.provider_cap_enforced,
    expiresAt: new Date(row.expires_at),
    settlementIdempotencyKey: row.settlement_idempotency_key ?? null,
    settledAmount: row.settled_amount === null ? null : BigInt(row.settled_amount),
    settledAt: row.settled_at ? new Date(row.settled_at) : null,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
  };
}

function toReceipt(row: ReservationRow): SettlementReceipt {
  return {
    reservationId: row.id,
    allocationId: row.allocation_id,
    settlementIdempotencyKey: row.settlement_idempotency_key as string,
    reservedAmount: BigInt(row.reserved_amount),
    settledAmount: BigInt(row.settled_amount as bigint),
    settledAt: new Date(row.settled_at as Date),
  };
}
