-- R2 repair: durable, monotonic, non-reused execution epoch + revocation/expiry
-- boundary across task lifecycle, contract binding, execution attempts, and
-- committed-result acceptance.
--
-- Additive and safe for existing production rows (metadata-only DEFAULT 1).

-- ---------------------------------------------------------------------------
-- 1. Durable monotonic execution_epoch on public.tasks
-- ---------------------------------------------------------------------------
ALTER TABLE public.tasks
    ADD COLUMN execution_epoch INTEGER NOT NULL DEFAULT 1,
    ADD CONSTRAINT tasks_execution_epoch_check CHECK (execution_epoch >= 1);

CREATE FUNCTION public.tasks_execution_epoch_monotonic_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.execution_epoch < OLD.execution_epoch THEN
        RAISE EXCEPTION
            'tasks.execution_epoch is monotonic and non-reused: % -> % rejected for task=%',
            OLD.execution_epoch, NEW.execution_epoch, OLD.id
            USING ERRCODE = 'MUN00';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.tasks_execution_epoch_monotonic_guard() FROM PUBLIC;

CREATE TRIGGER tasks_execution_epoch_monotonic
BEFORE UPDATE ON public.tasks
FOR EACH ROW EXECUTE FUNCTION public.tasks_execution_epoch_monotonic_guard();

-- ---------------------------------------------------------------------------
-- 2. Bind each execution attempt to its authoritative execution_epoch and
--    allow explicit attempt:reopened transitions after terminal episodes
-- ---------------------------------------------------------------------------
ALTER TABLE public.task_execution_attempts
    ADD COLUMN execution_epoch INTEGER NOT NULL DEFAULT 1,
    ADD CONSTRAINT task_execution_attempts_execution_epoch_check
        CHECK (execution_epoch >= 1);

ALTER TABLE public.task_execution_transitions
    DROP CONSTRAINT task_execution_transitions_event_type_check,
    ADD CONSTRAINT task_execution_transitions_event_type_check
        CHECK (event_type IN (
            'attempt:issued',
            'attempt:started',
            'attempt:succeeded',
            'attempt:failed',
            'attempt:cancelled',
            'attempt:retry_issued',
            'attempt:reopened'
        ));

-- ---------------------------------------------------------------------------
-- 3. Bind each pre-existing result binding to execution_epoch and optional
--    expires_at. When a caller omits execution_epoch, pin it to the attempt's
--    authoritative execution_epoch on INSERT.
-- ---------------------------------------------------------------------------
ALTER TABLE public.task_result_bindings
    ADD COLUMN execution_epoch INTEGER,
    ADD COLUMN expires_at TIMESTAMPTZ,
    ADD CONSTRAINT task_result_bindings_execution_epoch_check
        CHECK (execution_epoch IS NULL OR execution_epoch >= 1);

CREATE FUNCTION public.task_result_bindings_default_epoch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF NEW.execution_epoch IS NULL THEN
        SELECT a.execution_epoch
          INTO NEW.execution_epoch
          FROM public.task_execution_attempts a
         WHERE a.attempt_id = NEW.attempt_id
           AND a.task_id = NEW.task_id;
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_result_bindings_default_epoch() FROM PUBLIC;

CREATE TRIGGER task_result_bindings_pin_epoch
BEFORE INSERT ON public.task_result_bindings
FOR EACH ROW EXECUTE FUNCTION public.task_result_bindings_default_epoch();

-- ---------------------------------------------------------------------------
-- 4. Append-only revocation ledger for task/attempt/principal authority
-- ---------------------------------------------------------------------------
CREATE TABLE public.task_authority_revocations (
    id            UUID         NOT NULL,
    task_id       UUID         NOT NULL,
    attempt_id    UUID,
    principal_id  VARCHAR(256),
    revoked_epoch INTEGER      NOT NULL,
    reason        VARCHAR(256) NOT NULL,
    revoked_at    TIMESTAMPTZ  NOT NULL,

    CONSTRAINT task_authority_revocations_pkey PRIMARY KEY (id),
    CONSTRAINT task_authority_revocations_epoch_check CHECK (revoked_epoch >= 1),
    CONSTRAINT task_authority_revocations_task_id_fkey
        FOREIGN KEY (task_id) REFERENCES public.tasks(id)
        ON DELETE RESTRICT ON UPDATE RESTRICT
);

CREATE INDEX idx_task_authority_revocations_task
    ON public.task_authority_revocations(task_id);

CREATE INDEX idx_task_authority_revocations_task_epoch
    ON public.task_authority_revocations(task_id, revoked_epoch);

CREATE FUNCTION public.task_authority_revocations_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION
            'task_authority_revocations is append-only: UPDATE rejected for id=%',
            OLD.id
            USING ERRCODE = 'MUN00';
    ELSIF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION
            'task_authority_revocations is append-only: DELETE rejected for id=%',
            OLD.id
            USING ERRCODE = 'MUN00';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.task_authority_revocations_guard() FROM PUBLIC;

CREATE TRIGGER task_authority_revocations_append_only
BEFORE UPDATE OR DELETE ON public.task_authority_revocations
FOR EACH ROW EXECUTE FUNCTION public.task_authority_revocations_guard();

CREATE TRIGGER task_authority_revocations_no_truncate
BEFORE TRUNCATE ON public.task_authority_revocations
FOR EACH STATEMENT EXECUTE FUNCTION public.muneral_append_only_truncate_guard();

REVOKE INSERT, UPDATE, DELETE, TRUNCATE
ON public.task_authority_revocations FROM PUBLIC;
