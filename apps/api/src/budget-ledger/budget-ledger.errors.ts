// R2.5 typed budget-ledger refusals. Every refusal is returned (not thrown)
// from a position before the transaction's own mutations, so it leaves zero
// rows from the refused operation.

export class AllocationNotFoundError extends Error {
  public readonly code = 'BUDGET_ALLOCATION_NOT_FOUND' as const;
  constructor(public readonly allocationId: string) {
    super(`Budget allocation ${allocationId} does not exist`);
    this.name = 'AllocationNotFoundError';
  }
}

export class ReservationNotFoundError extends Error {
  public readonly code = 'BUDGET_RESERVATION_NOT_FOUND' as const;
  constructor(public readonly reservationId: string) {
    super(`Budget reservation ${reservationId} does not exist`);
    this.name = 'ReservationNotFoundError';
  }
}

/** The allocation's headroom cannot fund the request. */
export class InsufficientHeadroomError extends Error {
  public readonly code = 'BUDGET_INSUFFICIENT_HEADROOM' as const;
  constructor(
    public readonly allocationId: string,
    public readonly requested: bigint,
    public readonly headroom: bigint,
  ) {
    super(
      `Allocation ${allocationId} headroom ${headroom} cannot fund ${requested}`,
    );
    this.name = 'InsufficientHeadroomError';
  }
}

/** An idempotency key (reservation, settlement or allocation id) was reused with different content. */
export class IdempotencyCollisionError extends Error {
  public readonly code = 'BUDGET_IDEMPOTENCY_COLLISION' as const;
  constructor(
    public readonly subject: string,
    public readonly reason: string,
  ) {
    super(`Idempotency collision on ${subject}: ${reason}`);
    this.name = 'IdempotencyCollisionError';
  }
}

/** The reservation's current status does not permit the requested transition. */
export class ReservationStateError extends Error {
  public readonly code = 'BUDGET_RESERVATION_STATE' as const;
  constructor(
    public readonly reservationId: string,
    public readonly status: string,
    public readonly operation: string,
  ) {
    super(`Reservation ${reservationId} in status ${status} cannot ${operation}`);
    this.name = 'ReservationStateError';
  }
}

/** expire() before the post-lock clock_timestamp() reached expires_at. */
export class ReservationNotExpiredError extends Error {
  public readonly code = 'BUDGET_RESERVATION_NOT_EXPIRED' as const;
  constructor(
    public readonly reservationId: string,
    public readonly expiresAt: Date,
    public readonly now: Date,
  ) {
    super(
      `Reservation ${reservationId} expires at ${expiresAt.toISOString()}, now ${now.toISOString()}`,
    );
    this.name = 'ReservationNotExpiredError';
  }
}

/**
 * A settlement claimed more than the reserved upper bound. Nothing is written;
 * the caller must record the overrun with markUnresolved() and escalate.
 */
export class SettlementExceedsReservationError extends Error {
  public readonly code = 'BUDGET_SETTLEMENT_EXCEEDS_RESERVATION' as const;
  constructor(
    public readonly reservationId: string,
    public readonly reservedAmount: bigint,
    public readonly actualAmount: bigint,
  ) {
    super(
      `Settlement ${actualAmount} exceeds reservation ${reservationId} upper bound ${reservedAmount}`,
    );
    this.name = 'SettlementExceedsReservationError';
  }
}

export class InvalidBudgetInputError extends Error {
  public readonly code = 'BUDGET_INVALID_INPUT' as const;
  constructor(
    public readonly field: string,
    public readonly reason: string,
  ) {
    super(`Invalid budget input ${field}: ${reason}`);
    this.name = 'InvalidBudgetInputError';
  }
}

export type BudgetLedgerError =
  | AllocationNotFoundError
  | ReservationNotFoundError
  | InsufficientHeadroomError
  | IdempotencyCollisionError
  | ReservationStateError
  | ReservationNotExpiredError
  | SettlementExceedsReservationError
  | InvalidBudgetInputError;
