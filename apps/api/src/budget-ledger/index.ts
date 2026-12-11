// R2.5 (Arcana-Brain C334): public surface of the authoritative concurrent
// reservation ledger. No NestJS module, no controller, no runtime wiring.

export { BudgetLedgerService } from './budget-ledger.service.js';
export {
  AllocationNotFoundError,
  IdempotencyCollisionError,
  InsufficientHeadroomError,
  InvalidBudgetInputError,
  ReservationNotExpiredError,
  ReservationNotFoundError,
  ReservationStateError,
  SettlementExceedsReservationError,
} from './budget-ledger.errors.js';
export type { BudgetLedgerError } from './budget-ledger.errors.js';
export { LEDGER_ENTRY_TYPES, RESERVATION_STATUSES } from './budget-ledger.types.js';
export type {
  AllocationOutcome,
  AllocationSnapshot,
  CreateAllocationInput,
  CreateChildAllocationInput,
  LedgerEntryType,
  ReconcileInput,
  ReconcileOutcomeInput,
  ReservationOutcome,
  ReservationSnapshot,
  ReservationStatus,
  ReserveInput,
  SettleInput,
  SettlementOutcome,
  SettlementReceipt,
  TransitionOutcome,
} from './budget-ledger.types.js';
