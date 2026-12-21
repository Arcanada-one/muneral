-- b0b8992f / TRIAL #58: Workspace+actor scoped first-write Idempotency-Key replay store for POST /api/v1/tasks
CREATE TABLE "task_create_idempotency_records" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "workspace_id" UUID NOT NULL,
  "actor_id" UUID NOT NULL,
  "idempotency_key" VARCHAR(200) NOT NULL,
  "request_digest" VARCHAR(64) NOT NULL,
  "task_id" UUID NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT "task_create_idempotency_records_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "task_create_idempotency_key_nonempty" CHECK (length(trim("idempotency_key")) > 0),
  CONSTRAINT "task_create_idempotency_digest_hex" CHECK ("request_digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "task_create_idempotency_workspace_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "task_create_idempotency_task_fkey"
    FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "task_create_idempotency_workspace_actor_key_idx"
  ON "task_create_idempotency_records" ("workspace_id", "actor_id", "idempotency_key");

CREATE INDEX "task_create_idempotency_task_id_idx"
  ON "task_create_idempotency_records" ("task_id");
