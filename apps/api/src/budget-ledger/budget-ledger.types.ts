// R2.5 (Arcana-Brain C334): authoritative concurrent reservation ledger types.
// Every amount is an integer count of minor units carried as `bigint`; never
// coerce one to `number`.

export const RESERVATION_STATUSES = [
  'reserved',
  'settled',
  'released',
  'expired',
  'unresolved',
] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

export const LEDGER_ENTRY_TYPES = [
  'allocation_created',
  'child_allocated',
  'reserved',
  'settled',
  'released',
  'expired',
  'unresolved',
  'unresolved_settled',
  'unresolved_released',
] as const;
export type LedgerEntryType = (typeof LEDGER_ENTRY_TYPES)[number];

export interface AllocationSnapshot {
  id: string;
  parentAllocationId: string | null;
  label: string;
  authorizedLimit: bigint;
  childAllocated: bigint;
  settledSpend: bigint;
  reservedExposure: bigint;
  unresolvedExposure: bigint;
  version: number;
}

export interface ReservationSnapshot {
  id: string;
  allocationId: string;
  idempotencyKey: string;
  reservedAmount: bigint;
  status: ReservationStatus;
  providerCapEnforced: boolean;
  expiresAt: Date;
  settlementIdempotencyKey: string | null;
  settledAmount: bigint | null;
  settledAt: Date | null;
  resolvedAt: Date | null;
}

export interface CreateAllocationInput {
  /** Caller-chosen id; a repeat with the same id and limit is a replay. */
  id: string;
  label: string;
  authorizedLimit: bigint;
}

export interface CreateChildAllocationInput extends CreateAllocationInput {
  parentAllocationId: string;
}

export interface ReserveInput {
  allocationId: string;
  idempotencyKey: string;
  amount: bigint;
  /** Dispatch lease; expires_at = post-lock clock_timestamp() + ttlMs. */
  ttlMs: number;
  /**
   * True only when the upstream provider itself enforces the reserved upper
   * bound. A local estimate is not a cap: pass false. Stored as evidence; it
   * never frees exposure early (a lease timeout always goes to `unresolved`).
   */
  providerCapEnforced: boolean;
  /** Optional caller-chosen reservation id (otherwise generated). */
  reservationId?: string;
}

export interface SettleInput {
  reservationId: string;
  settlementIdempotencyKey: string;
  actualAmount: bigint;
}

export type ReconcileOutcomeInput =
  | { kind: 'charged'; settlementIdempotencyKey: string; actualAmount: bigint }
  | { kind: 'no_charge' };

export interface ReconcileInput {
  reservationId: string;
  outcome: ReconcileOutcomeInput;
}

export interface AllocationOutcome {
  allocation: AllocationSnapshot;
  replayed: boolean;
}

export interface ReservationOutcome {
  reservation: ReservationSnapshot;
  allocation: AllocationSnapshot;
  /** True when an existing reservation with the same idempotency key was returned. */
  replayed: boolean;
  /**
   * True only when the reservation row is committed and in status `reserved`.
   * It is computed after the transaction commits: a caller may dispatch only
   * on a value obtained from a resolved `reserve()` call.
   */
  dispatchAllowed: boolean;
}

/** Built exclusively from stored columns, so a replay is byte-identical. */
export interface SettlementReceipt {
  reservationId: string;
  allocationId: string;
  settlementIdempotencyKey: string;
  reservedAmount: bigint;
  settledAmount: bigint;
  settledAt: Date;
}

export interface SettlementOutcome {
  receipt: SettlementReceipt;
  /** True when the reservation was already settled with the same key. */
  replayed: boolean;
}

export interface TransitionOutcome {
  reservation: ReservationSnapshot;
  /** False when the call was a no-op on an already-terminal reservation. */
  changed: boolean;
}
