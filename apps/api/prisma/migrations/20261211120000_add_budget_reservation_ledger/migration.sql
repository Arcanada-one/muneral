-- R2.5 authoritative concurrent reservation ledger (Arcana-Brain C334).
--
-- Invariant, enforced by the database on every allocation row:
--   child_allocated + settled_spend + reserved_exposure + unresolved_exposure
--     <= authorized_limit
-- All amounts are strict integer minor units (BIGINT).
--
-- Additive: three new tables, no change to existing rows.

-- ---------------------------------------------------------------------------
-- 1. Allocations
-- ---------------------------------------------------------------------------
CREATE TABLE public.budget_allocations (
    id                   UUID         NOT NULL,
    parent_allocation_id UUID,
    label                VARCHAR(256) NOT NULL,
    authorized_limit     BIGINT       NOT NULL,
    child_allocated      BIGINT       NOT NULL DEFAULT 0,
    settled_spend        BIGINT       NOT NULL DEFAULT 0,
    reserved_exposure    BIGINT       NOT NULL DEFAULT 0,
    unresolved_exposure  BIGINT       NOT NULL DEFAULT 0,
    version              INTEGER      NOT NULL DEFAULT 1,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT clock_timestamp(),
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT budget_allocations_pkey PRIMARY KEY (id),
    CONSTRAINT budget_allocations_parent_fkey
        FOREIGN KEY (parent_allocation_id) REFERENCES public.budget_allocations(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT budget_allocations_not_self_parent
        CHECK (parent_allocation_id IS NULL OR parent_allocation_id <> id),
    CONSTRAINT budget_allocations_non_negative CHECK (
        authorized_limit >= 0
        AND child_allocated >= 0
        AND settled_spend >= 0
        AND reserved_exposure >= 0
        AND unresolved_exposure >= 0
    ),
    CONSTRAINT budget_allocations_version_check CHECK (version >= 1),
    CONSTRAINT budget_allocations_invariant CHECK (
        child_allocated + settled_spend + reserved_exposure + unresolved_exposure
            <= authorized_limit
    )
);

CREATE INDEX idx_budget_allocations_parent
    ON public.budget_allocations(parent_allocation_id);

-- authorized_limit and parent_allocation_id are fixed at creation: the parent
-- counted the child's authorized_limit exactly once, so changing either later
-- would break single counting.
CREATE FUNCTION public.budget_allocations_immutable_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.authorized_limit IS DISTINCT FROM OLD.authorized_limit
       OR NEW.parent_allocation_id IS DISTINCT FROM OLD.parent_allocation_id THEN
        RAISE EXCEPTION
            'budget_allocations.authorized_limit and parent_allocation_id are immutable: id=%',
            OLD.id
            USING ERRCODE = 'MUN00';
    END IF;
    IF NEW.version < OLD.version THEN
        RAISE EXCEPTION
            'budget_allocations.version is monotonic: % -> % rejected for id=%',
            OLD.version, NEW.version, OLD.id
            USING ERRCODE = 'MUN00';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.budget_allocations_immutable_guard() FROM PUBLIC;

CREATE TRIGGER budget_allocations_immutable
BEFORE UPDATE ON public.budget_allocations
FOR EACH ROW EXECUTE FUNCTION public.budget_allocations_immutable_guard();

-- ---------------------------------------------------------------------------
-- 2. Reservations
-- ---------------------------------------------------------------------------
CREATE TABLE public.budget_reservations (
    id                         UUID         NOT NULL,
    allocation_id              UUID         NOT NULL,
    idempotency_key            VARCHAR(256) NOT NULL,
    reserved_amount            BIGINT       NOT NULL,
    status                     VARCHAR(16)  NOT NULL DEFAULT 'reserved',
    provider_cap_enforced      BOOLEAN      NOT NULL,
    expires_at                 TIMESTAMPTZ  NOT NULL,
    settlement_idempotency_key VARCHAR(256),
    settled_amount             BIGINT,
    settled_at                 TIMESTAMPTZ,
    resolved_at                TIMESTAMPTZ,
    created_at                 TIMESTAMPTZ  NOT NULL DEFAULT clock_timestamp(),
    updated_at                 TIMESTAMPTZ  NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT budget_reservations_pkey PRIMARY KEY (id),
    CONSTRAINT budget_reservations_allocation_fkey
        FOREIGN KEY (allocation_id) REFERENCES public.budget_allocations(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT budget_reservations_allocation_idempotency_key
        UNIQUE (allocation_id, idempotency_key),
    CONSTRAINT budget_reservations_settlement_idempotency_key
        UNIQUE (settlement_idempotency_key),
    CONSTRAINT budget_reservations_status_check
        CHECK (status IN ('reserved', 'settled', 'released', 'expired', 'unresolved')),
    CONSTRAINT budget_reservations_amount_positive CHECK (reserved_amount > 0),
    -- A settlement never charges more than the reserved upper bound; an overrun
    -- must be recorded as unresolved exposure instead.
    CONSTRAINT budget_reservations_settled_amount_check CHECK (
        settled_amount IS NULL
        OR (settled_amount >= 0 AND settled_amount <= reserved_amount)
    ),
    CONSTRAINT budget_reservations_settled_shape CHECK (
        (status = 'settled')
            = (settlement_idempotency_key IS NOT NULL
               AND settled_amount IS NOT NULL
               AND settled_at IS NOT NULL)
    )
);

CREATE INDEX idx_budget_reservations_allocation_status
    ON public.budget_reservations(allocation_id, status);

-- ---------------------------------------------------------------------------
-- 3. Append-only ledger
-- ---------------------------------------------------------------------------
CREATE TABLE public.budget_ledger_entries (
    id                 UUID        NOT NULL,
    allocation_id      UUID        NOT NULL,
    reservation_id     UUID,
    entry_type         VARCHAR(32) NOT NULL,
    amount             BIGINT      NOT NULL,
    allocation_version INTEGER     NOT NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT budget_ledger_entries_pkey PRIMARY KEY (id),
    CONSTRAINT budget_ledger_entries_allocation_fkey
        FOREIGN KEY (allocation_id) REFERENCES public.budget_allocations(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT budget_ledger_entries_reservation_fkey
        FOREIGN KEY (reservation_id) REFERENCES public.budget_reservations(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT,
    CONSTRAINT budget_ledger_entries_type_check CHECK (entry_type IN (
        'allocation_created',
        'child_allocated',
        'reserved',
        'settled',
        'released',
        'expired',
        'unresolved',
        'unresolved_settled',
        'unresolved_released'
    )),
    CONSTRAINT budget_ledger_entries_amount_check CHECK (amount >= 0)
);

CREATE INDEX idx_budget_ledger_entries_allocation
    ON public.budget_ledger_entries(allocation_id);

CREATE INDEX idx_budget_ledger_entries_reservation
    ON public.budget_ledger_entries(reservation_id);

CREATE FUNCTION public.budget_ledger_entries_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION
            'budget_ledger_entries is append-only: UPDATE rejected for id=%',
            OLD.id
            USING ERRCODE = 'MUN00';
    ELSIF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'budget_ledger_entries is append-only: DELETE rejected for id=%',
            OLD.id
            USING ERRCODE = 'MUN00';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.budget_ledger_entries_guard() FROM PUBLIC;

CREATE TRIGGER budget_ledger_entries_append_only
BEFORE UPDATE OR DELETE ON public.budget_ledger_entries
FOR EACH ROW EXECUTE FUNCTION public.budget_ledger_entries_guard();

CREATE TRIGGER budget_ledger_entries_no_truncate
BEFORE TRUNCATE ON public.budget_ledger_entries
FOR EACH STATEMENT EXECUTE FUNCTION public.muneral_append_only_truncate_guard();

REVOKE INSERT, UPDATE, DELETE, TRUNCATE
ON public.budget_ledger_entries FROM PUBLIC;
