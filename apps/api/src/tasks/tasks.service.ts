import { humanTaskWhere } from '../auth/human-task-visibility.js';
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  Inject,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service.js';
import { CreateTaskDto } from './dto/create-task.dto.js';
import { UpdateTaskStatusDto } from './dto/update-task-status.dto.js';
import { UpdateTaskMetadataDto } from './dto/update-task-metadata.dto.js';
import { UpdateTaskContentDto } from './dto/update-task-content.dto.js';
import { QueryTasksDto } from './dto/query-tasks.dto.js';
import { AddDependencyDto } from './dto/add-dependency.dto.js';
import { CreateChecklistItemDto } from './dto/create-checklist-item.dto.js';
import { ActivityService } from '../activity/activity.service.js';
import { KanbanService } from '../ws/kanban.service.js';
import { createHash, randomUUID } from 'node:crypto';
import { isValidTransition } from '@muneral/types';
import type { Actor, TaskStatus } from '@muneral/types';
import { TaskFieldStateService } from './field-state/task-field-state.service.js';
import { TaskExecutionRecorderService } from '../execution-authority/task-execution-recorder.service.js';
import { agentOwnTaskWhere, agentStatusAuthorityWhere } from '../auth/agent-task-visibility.js';
import type { ProjectReadGrantEntry } from '../auth/project-read-grants.js';
import {
  PROJECT_READ_GRANTS,
  PROJECT_READ_GRANT_LIST,
  projectReadGrantState,
  renewalDueAt,
} from '../auth/project-read-grants.js';
import type { WorkspaceDigestGrantEntry } from '../auth/workspace-digest-grants.js';
import { digestRenewalDueAt } from '../auth/workspace-digest-grants.js';
import { QueryWorkspaceDigestDto } from './dto/query-workspace-digest.dto.js';
import { QueryWorkspaceDigestTransitionsDto } from './dto/query-workspace-digest-transitions.dto.js';
import {
  buildActiveStatusStalenessReport,
  type ActiveStatusStalenessReport,
  type ActiveStatusStalenessThresholds,
} from './active-status-staleness.report.js';
import {
  TRANSITION_ACTION,
  WORKSPACE_DIGEST_TRANSITIONS_COUNTED,
  buildDigestTransitionsReport,
  parseTransitionPayload,
  resolveDigestTransitionWindow,
  type DigestTransitionEvent,
} from './workspace-digest-transitions.report.js';
import {
  STATUS_TRANSITION_ACTION,
  buildStatusTransitionCountsReport,
  type StatusTransitionCountsReport,
  type StatusTransitionWindow,
} from './status-transition-counts.report.js';
import {
  buildTransitionReport,
  type TransitionReport,
  type TransitionReportWindow,
} from './transition-report.report.js';
import {
  computeTaskCreateRequestDigest,
  idempotencyPayloadMismatchException,
} from './task-create-idempotency.js';

/** MUN-0052: the activity action one task-index read records. */
export const PROJECT_INDEX_READ_ACTION = 'project:index_read';

/** MUN-0067: the activity action one active-status staleness report records. */
export const PROJECT_ACTIVE_STATUS_STALENESS_READ_ACTION =
  'project:active_status_staleness_read';

/** MUN-0075: the activity action one status-transition-counts report records. */
export const PROJECT_STATUS_TRANSITION_COUNTS_READ_ACTION =
  'project:status_transition_counts_read';

/** MUN-0076: the activity action one transition-report read records. */
export const PROJECT_TRANSITION_REPORT_READ_ACTION =
  'project:transition_report_read';

/** MUN-0052: what the index's `total` counts, stated in the answer (I4). */
export const PROJECT_INDEX_COUNTED =
  'every task of the project, all statuses including cancelled and archived';

/** MUN-0070: what `GET /tasks/:taskId/children` `total` counts. */
export const TASK_CHILDREN_COUNTED =
  'every direct child task of the parent (parentId match), all statuses including cancelled and archived';

/** A2-284: the activity action one workspace-digest read records. */
export const WORKSPACE_DIGEST_READ_ACTION = 'workspace:digest_read';

/** MUN-0069: the activity action one transition-sourced digest read records. */
export const WORKSPACE_DIGEST_TRANSITIONS_READ_ACTION =
  'workspace:digest_transitions_read';

/** A2-284: what the digest's `total` counts, stated in the answer — the count
 *  is BEFORE paging, so an empty page and an empty workspace are different
 *  answers rather than the same one. */
export const WORKSPACE_DIGEST_COUNTED =
  "every task of the key's own workspace matching the filters, before paging";

/**
 * A2-284: the only task columns `GET /tasks/digest` returns.
 *
 * An allowlist in the SELECT, not a strip after the read: a column added to
 * `tasks` later does not reach an agent key by default, which is the same
 * direction `@AgentScope` takes for routes. These seven are what the measured
 * consumer renders (`arcanada-assistant#76` — `MuneraTaskSchema` requires id,
 * projectId, title, status, createdAt, updatedAt and reads priority).
 *
 * What is NOT here and why: `description` (free text the digest never prints),
 * `createdById` / `actorType` (who did what is the activity log's question),
 * `bootstrapStamp`, `importedAt`, `revision`, `contractDigest`, `sprintId`,
 * `parentId`, `dueDate`, `estimateHours` — none is rendered, and every one of
 * them would be a fact about the board this key did not need.
 *
 * There is no `completedAt` to return: measured on this schema (2026-09-24),
 * `tasks` carries `createdAt` and `updatedAt` only. "Completed today" is
 * therefore `status=done` AND `updatedAt` inside the day — which is what the
 * consumer already asks for, and what its own comment records as
 * over-reporting exactly the case of a done task edited later the same day.
 */
const WORKSPACE_DIGEST_SELECT = {
  id: true,
  projectId: true,
  title: true,
  status: true,
  priority: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.TaskSelect;

/** MUN-0052: the only task columns the index returns (DEC-AUP-0029 R3). The
 *  title leaves as a hash; description, bootstrap stamp, creator id, import
 *  provenance and revision never leave at all. */
const PROJECT_INDEX_SELECT = {
  id: true,
  parentId: true,
  status: true,
  priority: true,
  actorType: true,
  createdAt: true,
  updatedAt: true,
  title: true,
} satisfies Prisma.TaskSelect;

/** MUN-0064: the exact-task identity route's complete database projection. */
const TASK_IDENTITY_SELECT = {
  id: true,
  projectId: true,
  status: true,
} satisfies Prisma.TaskSelect;

@Injectable()
export class TasksService {
  private readonly projectReadGrants: readonly ProjectReadGrantEntry[];

  constructor(
    private readonly prisma: PrismaService,
    private readonly activityService: ActivityService,
    private readonly kanbanService: KanbanService,
    private readonly fieldStateService: TaskFieldStateService,
    private readonly executionRecorder: TaskExecutionRecorderService,
    @Optional()
    @Inject(PROJECT_READ_GRANTS)
    projectReadGrants?: readonly ProjectReadGrantEntry[],
  ) {
    this.projectReadGrants = projectReadGrants ?? PROJECT_READ_GRANT_LIST;
  }

  async create(actor: Actor, dto: CreateTaskDto) {
    const { task } = await this.createWithIdempotency(actor, dto, null);
    return task;
  }

  async createWithIdempotency(
    actor: Actor,
    dto: CreateTaskDto,
    idempotencyKey: string | null,
  ) {
    const project = await this.prisma.project.findUnique({
      where: { id: dto.projectId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const requestDigest = idempotencyKey
      ? computeTaskCreateRequestDigest(dto)
      : null;

    const lookupReplay = async (
      client: Prisma.TransactionClient | PrismaService,
    ) => {
      if (!idempotencyKey || !requestDigest) return null;
      const rows = await client.$queryRaw<
        Array<{ task_id: string; request_digest: string }>
      >(Prisma.sql`
        SELECT task_id, request_digest
        FROM task_create_idempotency_records
        WHERE workspace_id = ${project.workspaceId}::uuid
          AND actor_id = ${actor.id}::uuid
          AND idempotency_key = ${idempotencyKey}
        LIMIT 1
      `);
      const existing = rows[0];
      if (!existing) return null;
      if (existing.request_digest !== requestDigest) {
        throw idempotencyPayloadMismatchException(idempotencyKey);
      }
      const existingTask = await client.task.findUnique({
        where: { id: existing.task_id },
      });
      if (!existingTask) return null;
      return existingTask;
    };

    const runCreateTransaction = async () => {
      return this.prisma.$transaction(
        async (tx) => {
          if (idempotencyKey && requestDigest) {
            const replayed = await lookupReplay(tx);
            if (replayed) {
              return { task: replayed, isReplay: true };
            }
          }

          const created = await tx.task.create({
            data: {
              projectId: dto.projectId,
              sprintId: dto.sprintId ?? null,
              parentId: dto.parentId ?? null,
              title: dto.title,
              description: dto.description ?? null,
              status: dto.status ?? 'todo',
              priority: dto.priority ?? 'medium',
              dueDate: dto.dueDate ?? null,
              estimateHours:
                dto.estimateHours != null
                  ? new Prisma.Decimal(dto.estimateHours)
                  : null,
              contractDigest: dto.contractDigest ?? null,
              createdById: actor.id,
              actorType: actor.type,
            },
          });

          if (idempotencyKey && requestDigest) {
            await tx.$executeRaw(Prisma.sql`
              INSERT INTO task_create_idempotency_records (
                id,
                workspace_id,
                actor_id,
                idempotency_key,
                request_digest,
                task_id
              ) VALUES (
                ${randomUUID()}::uuid,
                ${project.workspaceId}::uuid,
                ${actor.id}::uuid,
                ${idempotencyKey},
                ${requestDigest},
                ${created.id}::uuid
              )
            `);
          }

          // Save tags
          if (dto.tags?.length) {
            await tx.taskTag.createMany({
              data: dto.tags.map((tag) => ({ taskId: created.id, tag })),
            });
          }

          // Recompute field state using resolved entity (not DTO — defaults applied above)
          await this.fieldStateService.recompute(tx, created);

          await tx.activityLog.create({
            data: {
              workspaceId: project.workspaceId,
              taskId: created.id,
              actorType: actor.type,
              actorId: actor.id,
              action: 'task:created',
              payload: { title: created.title, status: created.status } as Prisma.InputJsonValue,
            },
          });

          return { task: created, isReplay: false };
        },
        { timeout: 10_000, isolationLevel: 'ReadCommitted' },
      );
    };

    let result: { task: Awaited<ReturnType<typeof this.prisma.task.create>>; isReplay: boolean };
    try {
      result = await runCreateTransaction();
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      const metaCode =
        typeof err === 'object' &&
        err !== null &&
        'meta' in err &&
        typeof (err as { meta?: { code?: unknown } }).meta === 'object' &&
        (err as { meta?: { code?: unknown } }).meta !== null
          ? String((err as { meta?: { code?: unknown } }).meta?.code ?? '')
          : '';
      const msg = err instanceof Error ? err.message : '';
      const isUniqueViolation =
        code === 'P2002' ||
        code === '23505' ||
        metaCode === '23505' ||
        msg.includes('task_create_idempotency_workspace_actor_key_idx');
      if (idempotencyKey && isUniqueViolation) {
        const replayed = await lookupReplay(this.prisma);
        if (replayed) {
          return { task: replayed, isReplay: true };
        }
      }
      throw err;
    }

    if (result.isReplay) {
      return result;
    }

    this.kanbanService.notify(project.id, 'task:created', result.task);

    // MUN-0040: additive — a task created directly in `in_progress` starts an
    // execution attempt too. Best-effort, never blocks the response.
    if (result.task.status === 'in_progress') {
      await this.executionRecorder.onStatusTransition(
        result.task.id,
        'in_progress',
        randomUUID(),
      );
    }

    return result;
  }

  async findOne(taskId: string, humanUserId?: string) {
    const task = humanUserId
      ? await this.prisma.task.findFirst({ where: { id: taskId, ...humanTaskWhere(humanUserId) } })
      : await this.prisma.task.findUnique({ where: { id: taskId } });
    if (!task) {
      throw new NotFoundException('Task not found');
    }
    return task;
  }

  /** MUN-0064 — the bodyless identity projection needed to resolve a task's project. */
  async findIdentity(taskId: string, humanUserId?: string) {
    const identity = humanUserId
      ? await this.prisma.task.findFirst({
          where: { id: taskId, ...humanTaskWhere(humanUserId) },
          select: TASK_IDENTITY_SELECT,
        })
      : await this.prisma.task.findUnique({
          where: { id: taskId },
          select: TASK_IDENTITY_SELECT,
        });
    if (!identity) {
      throw new NotFoundException('Task not found');
    }
    return identity;
  }

  /**
   * A live project grant admits only the task metadata projection for an
   * unassigned task. Recheck the exact grant and bind the database query to its
   * project and the credential workspace. The audit write must succeed before
   * this method returns any task fields.
   */
  async findOneForProjectReadGrant(
    taskId: string,
    projectId: string,
    workspaceId: string,
    agentId: string,
    grant: ProjectReadGrantEntry,
  ) {
    const state = projectReadGrantState(agentId, projectId, new Date(), this.projectReadGrants);
    if (state.kind !== 'live' || state.entry !== grant) {
      throw new ForbiddenException('Task is not in scope for this key.');
    }

    const task = await this.prisma.task.findFirst({
      where: { id: taskId, projectId, project: { workspaceId } },
      select: { id: true, projectId: true, title: true, description: true, status: true },
    });
    if (!task) throw new ForbiddenException('Task is not in scope for this key.');

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: PROJECT_INDEX_READ_ACTION,
        payload: { projectId, decision: grant.decision, rowCount: 1 } as Prisma.InputJsonValue,
      },
      select: { id: true },
    });

    return { ...task, auditEventId: audit.id };
  }

  /**
   * Tasks in a project.
   *
   * MUN-0043: when `scopedToAgentId` is given the answer is narrowed to the
   * tasks that agent is assigned to — or, since MUN-0051, created (see
   * agentOwnTaskWhere). The parameter is the agent resolved from
   * an API key by `AgentTaskScopeGuard`; a human JWT caller passes its verified user ID and is restricted
   * to current workspace memberships. Narrowing lives here rather than in the controller
   * so the database, not a post-filter, is what never returns the other rows.
   */
  async findByProject(projectId: string, scopedToAgentId?: string, humanUserId?: string) {
    return this.prisma.task.findMany({
      where: {
        projectId,
        ...humanTaskWhere(humanUserId),
        ...(scopedToAgentId ? agentOwnTaskWhere(scopedToAgentId) : {}),
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  /**
   * MUN-0052 — the task index of a project, for an agent key holding a read
   * grant (`@AgentScope('project-index')`, DEC-AUP-0029).
   *
   * Every task of the project, every status (cancelled and archived included),
   * as ids, status and a sha256 of the title — enough to count and reconcile a
   * board, not enough to read it. The query selects the title only to hash it;
   * the plain title is never put in the answer.
   *
   * Each read writes one activity row naming the agent, the project, the
   * decision and the row count BEFORE it answers, and the answer carries that
   * row's id: a caller's receipt can prove one logged event per read without a
   * database read path. A read whose row cannot be written fails.
   */
  async indexForProject(
    projectId: string,
    agentId: string,
    grant: ProjectReadGrantEntry,
  ) {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    });
    if (!project) {
      throw new NotFoundException(`Project ${projectId} not found.`);
    }

    const rows = await this.prisma.task.findMany({
      where: { projectId },
      select: PROJECT_INDEX_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const tasks = rows.map(({ title, ...rest }) => ({
      ...rest,
      titleSha256: createHash('sha256').update(title, 'utf8').digest('hex'),
    }));

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId: project.workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: PROJECT_INDEX_READ_ACTION,
        payload: {
          projectId,
          decision: grant.decision,
          rowCount: tasks.length,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });
    // Read back from the same table: how many index reads this agent has on
    // record in the workspace, this one included. A caller comparing two
    // answers sees the rows persist without any other route to the log.
    const auditReadCount = await this.prisma.activityLog.count({
      where: { workspaceId: project.workspaceId, actorId: agentId, action: PROJECT_INDEX_READ_ACTION },
    });

    return {
      projectId,
      counted: PROJECT_INDEX_COUNTED,
      total: tasks.length,
      generatedAt: audit.createdAt.toISOString(),
      auditEventId: audit.id,
      auditReadCount,
      // MUN-0055 (DEC-AUP-0033 R3): `renewalDueAt` is how a lapse becomes
      // visible BEFORE it happens. The first grant went quiet at its `until`
      // and nothing noticed for two days; every caller already writes this
      // envelope into a receipt, so the warning rides the read it already does
      // rather than needing a watcher nobody would run.
      // DEC-AUP-0033 A3: a standing grant has no renewal, so the field is
      // omitted rather than carrying a date nobody is expected to reach.
      grant:
        grant.standing === true
          ? { decision: grant.decision, until: grant.until }
          : {
              decision: grant.decision,
              until: grant.until,
              renewalDueAt: renewalDueAt(grant),
            },
      tasks,
    };
  }

  /**
   * MUN-0067 — grant-scoped active-status staleness report.
   *
   * Uses the same bodyless columns as `indexForProject` under the same
   * project-index grant. Ages `in_progress` / `review` / `blocked` by
   * `generatedAt - updatedAt`. Never PATCHes statuses (`autoPatch: false`).
   * Title/description never leave; title is hashed exactly as the index.
   */
  async activeStatusStalenessForProject(
    projectId: string,
    agentId: string,
    grant: ProjectReadGrantEntry,
    thresholds: ActiveStatusStalenessThresholds,
  ): Promise<
    ActiveStatusStalenessReport & {
      auditEventId: string;
      auditReadCount: number;
      grant:
        | { decision: string; until: string }
        | { decision: string; until: string; renewalDueAt: string };
    }
  > {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    });
    if (!project) {
      throw new NotFoundException(`Project ${projectId} not found.`);
    }

    const rows = await this.prisma.task.findMany({
      where: { projectId },
      select: PROJECT_INDEX_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const tasks = rows.map(({ title, ...rest }) => ({
      ...rest,
      createdAt: rest.createdAt.toISOString(),
      updatedAt: rest.updatedAt.toISOString(),
      titleSha256: createHash('sha256').update(title, 'utf8').digest('hex'),
    }));

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId: project.workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: PROJECT_ACTIVE_STATUS_STALENESS_READ_ACTION,
        payload: {
          projectId,
          decision: grant.decision,
          rowCount: tasks.length,
          softDays: thresholds.softDays,
          hardDays: thresholds.hardDays,
          autoPatch: false,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });

    const auditReadCount = await this.prisma.activityLog.count({
      where: {
        workspaceId: project.workspaceId,
        actorId: agentId,
        action: PROJECT_ACTIVE_STATUS_STALENESS_READ_ACTION,
      },
    });

    const report = buildActiveStatusStalenessReport(
      {
        projectId,
        generatedAt: audit.createdAt.toISOString(),
        tasks,
      },
      thresholds,
    );

    return {
      ...report,
      auditEventId: audit.id,
      auditReadCount,
      grant:
        grant.standing === true
          ? { decision: grant.decision, until: grant.until }
          : {
              decision: grant.decision,
              until: grant.until,
              renewalDueAt: renewalDueAt(grant),
            },
    };
  }

  /**
   * MUN-0075 — grant-scoped status-transition counts for one project.
   *
   * Same project-index grant as `indexForProject`. Counts only
   * `task:status_changed` activity rows whose taskId is currently in the
   * project cohort and whose createdAt falls in the half-open UTC window.
   * Never PATCHes status; never returns free-text titles.
   */
  async statusTransitionCountsForProject(
    projectId: string,
    agentId: string,
    grant: ProjectReadGrantEntry,
    window: StatusTransitionWindow,
  ): Promise<
    StatusTransitionCountsReport & {
      auditEventId: string;
      auditReadCount: number;
      grant:
        | { decision: string; until: string }
        | { decision: string; until: string; renewalDueAt: string };
    }
  > {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    });
    if (!project) {
      throw new NotFoundException(`Project ${projectId} not found.`);
    }

    const taskRows = await this.prisma.task.findMany({
      where: { projectId },
      select: { id: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const taskIds = taskRows.map((row) => row.id);

    const events =
      taskIds.length === 0
        ? []
        : await this.prisma.activityLog.findMany({
            where: {
              action: STATUS_TRANSITION_ACTION,
              taskId: { in: taskIds },
              createdAt: {
                gte: new Date(window.startMs),
                lt: new Date(window.endMs),
              },
            },
            select: { id: true, taskId: true, createdAt: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId: project.workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: PROJECT_STATUS_TRANSITION_COUNTS_READ_ACTION,
        payload: {
          projectId,
          decision: grant.decision,
          cohortTaskCount: taskIds.length,
          observedTotal: events.length,
          startInclusiveUtc: window.startInclusiveUtc,
          endExclusiveUtc: window.endExclusiveUtc,
          autoPatch: false,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });

    const auditReadCount = await this.prisma.activityLog.count({
      where: {
        workspaceId: project.workspaceId,
        actorId: agentId,
        action: PROJECT_STATUS_TRANSITION_COUNTS_READ_ACTION,
      },
    });

    const report = buildStatusTransitionCountsReport({
      projectId,
      generatedAt: audit.createdAt.toISOString(),
      auditEventId: audit.id,
      cohortTaskCount: taskIds.length,
      window,
      events: events.map((event) => ({
        id: event.id,
        taskId: event.taskId as string,
        createdAt: event.createdAt.toISOString(),
        createdAtMs: event.createdAt.getTime(),
      })),
    });

    return {
      ...report,
      auditEventId: audit.id,
      auditReadCount,
      grant:
        grant.standing === true
          ? { decision: grant.decision, until: grant.until }
          : {
              decision: grant.decision,
              until: grant.until,
              renewalDueAt: renewalDueAt(grant),
            },
    };
  }

  /**
   * MUN-0076 — grant-scoped transition report for one project.
   *
   * Same project-index grant as `indexForProject`. Returns the current cohort
   * statusCounts histogram plus `task:status_changed` dailyCounts and
   * from→to edgeCounts inside the half-open UTC window. Never PATCHes status;
   * never returns free-text titles.
   */
  async transitionReportForProject(
    projectId: string,
    agentId: string,
    grant: ProjectReadGrantEntry,
    window: TransitionReportWindow,
  ): Promise<
    TransitionReport & {
      auditEventId: string;
      auditReadCount: number;
      grant:
        | { decision: string; until: string }
        | { decision: string; until: string; renewalDueAt: string };
    }
  > {
    const project = await this.prisma.project.findUnique({
      where: { id: projectId },
      select: { workspaceId: true },
    });
    if (!project) {
      throw new NotFoundException(`Project ${projectId} not found.`);
    }

    const taskRows = await this.prisma.task.findMany({
      where: { projectId },
      select: { id: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const taskIds = taskRows.map((row) => row.id);

    const events =
      taskIds.length === 0
        ? []
        : await this.prisma.activityLog.findMany({
            where: {
              action: STATUS_TRANSITION_ACTION,
              taskId: { in: taskIds },
              createdAt: {
                gte: new Date(window.startMs),
                lt: new Date(window.endMs),
              },
            },
            select: { id: true, taskId: true, createdAt: true, payload: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          });

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId: project.workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: PROJECT_TRANSITION_REPORT_READ_ACTION,
        payload: {
          projectId,
          decision: grant.decision,
          cohortTaskCount: taskIds.length,
          observedTotal: events.length,
          startInclusiveUtc: window.startInclusiveUtc,
          endExclusiveUtc: window.endExclusiveUtc,
          autoPatch: false,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });

    const auditReadCount = await this.prisma.activityLog.count({
      where: {
        workspaceId: project.workspaceId,
        actorId: agentId,
        action: PROJECT_TRANSITION_REPORT_READ_ACTION,
      },
    });

    const report = buildTransitionReport({
      projectId,
      generatedAt: audit.createdAt.toISOString(),
      auditEventId: audit.id,
      cohortStatuses: taskRows.map((row) => row.status),
      window,
      events: events.map((event) => {
        const payload =
          event.payload !== null &&
          typeof event.payload === 'object' &&
          !Array.isArray(event.payload)
            ? (event.payload as Record<string, unknown>)
            : {};
        return {
          id: event.id,
          taskId: event.taskId as string,
          createdAt: event.createdAt.toISOString(),
          createdAtMs: event.createdAt.getTime(),
          from: typeof payload.from === 'string' ? payload.from : undefined,
          to: typeof payload.to === 'string' ? payload.to : undefined,
        };
      }),
    });

    return {
      ...report,
      auditEventId: audit.id,
      auditReadCount,
      grant:
        grant.standing === true
          ? { decision: grant.decision, until: grant.until }
          : {
              decision: grant.decision,
              until: grant.until,
              renewalDueAt: renewalDueAt(grant),
            },
    };
  }


  /**
   * A2-284 — the workspace task digest for an agent key holding a grant
   * (`@AgentScope('workspace-digest')`).
   *
   * Why this route exists at all: `GET /tasks` answers a `mun_sk_` key 403
   * (unmarked route, MUN-0043) while its own DTO names the assistant's digest
   * as the consumer it was built for, and the one route a key COULD reach —
   * `GET /tasks/project/:id` — answered `[]` on a board of 880+ rows because
   * the key owns none of them. Measured live 2026-09-24, A2-281. An authorised,
   * well-formed, completely empty answer is worse than the 403: nothing about
   * it looks wrong.
   *
   * Why a route of its own rather than `@AgentScope` on `GET /tasks`:
   * `query()` above has no workspace narrowing at all, by design, so scoping it
   * would mean a conditional narrowing whose DEFAULT is every workspace — one
   * forgotten branch away from a cross-tenant list. Here the workspace is a
   * required parameter of the only method the route calls, ANDed into the where
   * clause below; there is no argument list that answers unscoped. The cost is
   * named in `docs/agent-workspace-digest.md`: the consumer changes one path.
   *
   * Each read writes one activity row naming the agent, the decision and the
   * row count before it answers, and the answer carries that row's id — the
   * same receipt discipline as the project index (MUN-0052). A read whose row
   * cannot be written fails.
   */
  async digestForWorkspace(
    workspaceId: string,
    agentId: string,
    grant: WorkspaceDigestGrantEntry,
    dto: QueryWorkspaceDigestDto,
  ) {
    const limit = dto.limit ?? 50;
    const offset = dto.offset ?? 0;

    // The workspace filter is written FIRST and never from the dto: the caller
    // supplies filters, not scope. `projectId` below can only narrow inside it
    // — a project of another workspace yields an empty page, not a refusal and
    // not somebody else's board.
    const where: Prisma.TaskWhereInput = { project: { workspaceId } };
    if (dto.status) where.status = dto.status;
    if (dto.projectId) where.projectId = dto.projectId;
    if (dto.updatedSince || dto.updatedBefore) {
      where.updatedAt = {
        ...(dto.updatedSince ? { gte: new Date(dto.updatedSince) } : {}),
        ...(dto.updatedBefore ? { lt: new Date(dto.updatedBefore) } : {}),
      };
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.task.findMany({
        where,
        select: WORKSPACE_DIGEST_SELECT,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: limit,
        skip: offset,
      }),
      this.prisma.task.count({ where }),
    ]);

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: WORKSPACE_DIGEST_READ_ACTION,
        payload: {
          decision: grant.decision,
          rowCount: items.length,
          total,
          // The filters, not the rows: what was asked is the part an auditor
          // cannot reconstruct afterwards. Free text never enters the log
          // because no filter here carries any.
          filters: {
            status: dto.status ?? null,
            projectId: dto.projectId ?? null,
            updatedSince: dto.updatedSince ?? null,
            updatedBefore: dto.updatedBefore ?? null,
            limit,
            offset,
          },
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });

    return {
      // The first four keys, in this order, are the envelope `GET /tasks`
      // already answers, so a consumer moving to this route changes its path
      // and nothing else.
      items,
      total,
      limit,
      offset,
      counted: WORKSPACE_DIGEST_COUNTED,
      generatedAt: audit.createdAt.toISOString(),
      auditEventId: audit.id,
      // The lapse warning rides the read the consumer already does — see
      // workspace-digest-grants.ts on the two days of silence that cost. A
      // standing grant (DEC-AUP-0049 A7) has nothing to renew, so the key is
      // omitted rather than sent empty.
      grant: grant.standing
        ? { decision: grant.decision, until: grant.until }
        : {
            decision: grant.decision,
            until: grant.until,
            renewalDueAt: digestRenewalDueAt(grant),
          },
    };
  }

  /**
   * MUN-0069 — transition-sourced workspace digest counts.
   *
   * Same `@AgentScope('workspace-digest')` grant as `digestForWorkspace`. Counts
   * `task:status_changed` inside a half-open activity window. Comment volume and
   * `updatedAt` edits are excluded. Age crossings stay on MUN-0067. Optional
   * bodyless status histogram is a current-row snapshot, not a transition count.
   * Item titles remain plaintext (PREFIX-NNNN visibility for digest consumers).
   */
  async digestTransitionsForWorkspace(
    workspaceId: string,
    agentId: string,
    grant: WorkspaceDigestGrantEntry,
    dto: QueryWorkspaceDigestTransitionsDto,
  ) {
    const window = resolveDigestTransitionWindow({
      sinceInclusive: dto.sinceInclusive,
      beforeExclusive: dto.beforeExclusive,
    });
    const limit = dto.limit ?? 50;
    const offset = dto.offset ?? 0;
    const includeStatusHistogram = dto.includeStatusHistogram === 'true';

    const since = new Date(window.sinceInclusive);
    const before = new Date(window.beforeExclusive);

    const activityWhere: Prisma.ActivityLogWhereInput = {
      workspaceId,
      action: TRANSITION_ACTION,
      createdAt: { gte: since, lt: before },
      ...(dto.projectId
        ? { task: { is: { projectId: dto.projectId } } }
        : {}),
    };

    const rows = await this.prisma.activityLog.findMany({
      where: activityWhere,
      select: {
        id: true,
        taskId: true,
        createdAt: true,
        payload: true,
        task: {
          select: {
            id: true,
            projectId: true,
            title: true,
            status: true,
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });

    const events: DigestTransitionEvent[] = [];
    for (const row of rows) {
      if (!row.taskId || !row.task) continue;
      const parsed = parseTransitionPayload(row.payload);
      if (!parsed) continue;
      events.push({
        id: row.id,
        taskId: row.taskId,
        createdAt: row.createdAt.toISOString(),
        from: parsed.from,
        to: parsed.to,
        projectId: row.task.projectId,
        title: row.task.title,
        status: row.task.status as TaskStatus,
      });
    }

    let statusRows: { status: string }[] | undefined;
    if (includeStatusHistogram) {
      statusRows = await this.prisma.task.findMany({
        where: {
          project: { workspaceId },
          ...(dto.projectId ? { projectId: dto.projectId } : {}),
        },
        select: { status: true },
      });
    }

    const report = buildDigestTransitionsReport({
      window,
      events,
      limit,
      offset,
      statusRows,
    });

    const audit = await this.prisma.activityLog.create({
      data: {
        workspaceId,
        taskId: null,
        actorType: 'agent',
        actorId: agentId,
        action: WORKSPACE_DIGEST_TRANSITIONS_READ_ACTION,
        payload: {
          decision: grant.decision,
          rowCount: report.items.length,
          total: report.total,
          filters: {
            sinceInclusive: window.sinceInclusive,
            beforeExclusive: window.beforeExclusive,
            projectId: dto.projectId ?? null,
            includeStatusHistogram,
            limit,
            offset,
          },
          counted: WORKSPACE_DIGEST_TRANSITIONS_COUNTED,
          ageCrossingsIncluded: false,
          commentVolumeIncluded: false,
        } as Prisma.InputJsonValue,
      },
      select: { id: true, createdAt: true },
    });

    return {
      ...report,
      generatedAt: audit.createdAt.toISOString(),
      auditEventId: audit.id,
      grant: grant.standing
        ? { decision: grant.decision, until: grant.until }
        : {
            decision: grant.decision,
            until: grant.until,
            renewalDueAt: digestRenewalDueAt(grant),
          },
    };
  }

  /**
   * Filtered task query across projects.
   *
   * Until this existed the only listing was findByProject, so a consumer that
   * wanted "everything that reached done today" had to enumerate projects and
   * merge the results — correct only for as long as it remembered to add the
   * next project. The assistant's digest took the other way out and read a
   * Markdown snapshot from disk instead; when that file feed was switched off
   * on 2026-08-14 the digest kept publishing the stale snapshot for 25 days.
   * A consumer should not have to choose between a scan and a stale file.
   *
   * Access is deliberately no wider than findByProject already is: the auth
   * guard on this controller authenticates but does not scope by workspace,
   * and widening that is a separate change with its own review — not something
   * to slip in under a new query parameter.
   *
   * Returns `total` alongside the page so a caller can tell "nothing matched"
   * apart from "the first page happened to be empty" — an empty list with no
   * count is exactly the shape that reads as a clean bill of health.
   */
  async query(dto: QueryTasksDto, humanUserId?: string) {
    const limit = dto.limit ?? 50;
    const offset = dto.offset ?? 0;

    const where: Prisma.TaskWhereInput = humanUserId
      ? { project: { workspace: { members: { some: { userId: humanUserId } } } } }
      : {};
    if (dto.status) where.status = dto.status;
    if (dto.projectId) where.projectId = dto.projectId;
    if (dto.contractDigest) where.contractDigest = dto.contractDigest;
    if (dto.updatedSince || dto.updatedBefore) {
      where.updatedAt = {
        ...(dto.updatedSince ? { gte: new Date(dto.updatedSince) } : {}),
        ...(dto.updatedBefore ? { lt: new Date(dto.updatedBefore) } : {}),
      };
    }

    const [items, total] = await this.prisma.$transaction([
      this.prisma.task.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.task.count({ where }),
    ]);

    return { items, total, limit, offset };
  }

  async updateStatus(
    taskId: string,
    actor: Actor,
    dto: UpdateTaskStatusDto,
  ) {
    const task = await this.findOne(taskId);
    const project = await this.prisma.project.findUnique({
      where: { id: task.projectId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    // MUN-0054: a repeat of a move already made is not a transition and not a
    // fault. The map has no self-edges (`todo → todo` is "invalid"), which
    // answered 400 to an unattended caller retrying after a lost response —
    // and a 400 it could not distinguish from a real refusal. Answer 200 with
    // the task as it is and `idempotent: true`, and write NOTHING: no task
    // update, no field-state recompute (the ETag must not move), no activity
    // row (the log would claim a move that did not happen), no kanban event,
    // and no execution-authority recording (a second `in_progress` would open
    // or misattribute an attempt — see TaskExecutionRecorderService).
    if (task.status === dto.status) {
      return { ...task, idempotent: true };
    }

    if (!isValidTransition(task.status as TaskStatus, dto.status)) {
      throw new BadRequestException(
        `Invalid status transition: ${task.status} → ${dto.status}`,
      );
    }

    const previousStatus = task.status;

    const updated = await this.prisma.$transaction(
      async (tx) => {
        let u;
        if (dto.expectedExecutionEpoch !== undefined) {
          const changed = await tx.task.updateMany({
            where: {
              id: taskId,
              status: previousStatus,
              executionEpoch: dto.expectedExecutionEpoch,
            },
            data: {
              status: dto.status,
              executionEpoch: { increment: 1 },
            },
          });
          if (changed.count !== 1) {
            throw new ConflictException({
              code: 'EXECUTION_EPOCH_CONFLICT',
              message:
                'Task status or execution epoch changed concurrently; refresh and retry',
            });
          }
          u = await tx.task.findUniqueOrThrow({ where: { id: taskId } });
        } else {
          if (dto.status === 'cancelled') {
            // Serialize against ResultAuthorityService.commitOwnedResult (which
            // acquires FOR UPDATE on public.tasks) and refuse silently overwriting
            // a task that already has a committed result.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const rawTx = tx as any;
            if (typeof rawTx.$queryRaw === 'function') {
              await rawTx.$queryRaw`
                SELECT id
                  FROM public.tasks
                 WHERE id = ${taskId}::uuid
                   FOR UPDATE
              `;
            }
            if (
              rawTx.taskCommittedResultRef &&
              typeof rawTx.taskCommittedResultRef.findFirst === 'function'
            ) {
              const committed = await rawTx.taskCommittedResultRef.findFirst({
                where: { taskId },
                select: { resultRefId: true },
              });
              if (committed) {
                throw new ConflictException({
                  code: 'RESULT_ALREADY_COMMITTED',
                  message:
                    'Cannot cancel a task that already has a committed execution result',
                });
              }
            }
          }
          u = await tx.task.update({
            where: { id: taskId },
            data: {
              status: dto.status,
              executionEpoch: { increment: 1 },
            },
          });
        }

        await this.fieldStateService.recompute(tx, u);

        await tx.activityLog.create({
          data: {
            workspaceId: project.workspaceId,
            taskId: task.id,
            actorType: actor.type,
            actorId: actor.id,
            action: 'task:status_changed',
            payload: { from: previousStatus, to: dto.status } as Prisma.InputJsonValue,
          },
        });

        return u;
      },
      { timeout: 10_000, isolationLevel: 'ReadCommitted' },
    );

    this.kanbanService.notify(project.id, 'task:moved', {
      taskId: task.id,
      from: previousStatus,
      to: dto.status,
    });

    // MUN-0040: record the execution attempt this transition implies.
    // Additive and best-effort — see TaskExecutionRecorderService header for
    // why a recording failure must never fail the status transition itself.
    await this.executionRecorder.onStatusTransition(
      task.id,
      dto.status,
      randomUUID(),
    );

    return updated;
  }

  /**
   * MUN-0077 — agent-safe metadata PATCH. Persists only priority / dueDate /
   * estimateHours / sprintId. Never touches title, description or status.
   * Returns the updated task plus the activity row id written in the same
   * transaction so a caller can pin the write without a second read.
   */
  /**
   * MUN-0085 — audited title/description edit (`PATCH /tasks/:taskId/content`).
   * Serializes on `SELECT ... FOR UPDATE`, re-verifies credential custody inside
   * the transaction (creator/executor agent in workspace, or non-viewer human
   * workspace member), enforces optional `expectedExecutionEpoch` CAS (409
   * `EXECUTION_EPOCH_CONFLICT`), increments `executionEpoch`, recomputes
   * `TaskFieldState`, and appends a `task:content_updated` activity row with
   * before/after SHA-256 digests.
   */
  async updateContent(taskId: string, actor: Actor, dto: UpdateTaskContentDto) {
    const hasTitle = dto.title !== undefined;
    const hasDescription = dto.description !== undefined;
    if (!hasTitle && !hasDescription) {
      throw new BadRequestException(
        'At least one of title or description is required.',
      );
    }

    let trimmedTitle: string | undefined;
    if (hasTitle) {
      trimmedTitle = dto.title!.trim();
      if (trimmedTitle.length === 0) {
        throw new BadRequestException('title must be a non-empty string.');
      }
    }

    const digestText = (value: string | null) =>
      value === null ? null : createHash('sha256').update(value, 'utf8').digest('hex');

    const { updated, projectId, auditEventId } = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM tasks WHERE id = ${taskId}::uuid FOR UPDATE`;

        const scopeWhere: Prisma.TaskWhereInput =
          actor.type === 'human'
            ? {
                id: taskId,
                project: {
                  workspace: {
                    members: {
                      some: {
                        userId: actor.id,
                        role: { in: ['owner', 'manager', 'developer'] },
                      },
                    },
                  },
                },
              }
            : {
                id: taskId,
                project: { workspace: { agents: { some: { id: actor.id } } } },
                ...agentStatusAuthorityWhere(actor.id),
              };

        const current = await tx.task.findFirst({
          where: scopeWhere,
          select: {
            id: true,
            title: true,
            description: true,
            executionEpoch: true,
            projectId: true,
            project: { select: { workspaceId: true } },
          },
        });
        if (!current) {
          throw new ForbiddenException('Task content edit is outside credential scope');
        }

        if (
          dto.expectedExecutionEpoch !== undefined &&
          current.executionEpoch !== dto.expectedExecutionEpoch
        ) {
          throw new ConflictException({
            code: 'EXECUTION_EPOCH_CONFLICT',
            expectedExecutionEpoch: dto.expectedExecutionEpoch,
            currentExecutionEpoch: current.executionEpoch,
            message:
              'Task execution epoch changed concurrently; refresh and retry',
          });
        }

        const data: Prisma.TaskUncheckedUpdateInput = {
          executionEpoch: { increment: 1 },
        };
        const changedFields: string[] = [];
        if (hasTitle) {
          data.title = trimmedTitle!;
          changedFields.push('title');
        }
        if (hasDescription) {
          data.description = dto.description!;
          changedFields.push('description');
        }

        const u = await tx.task.update({
          where: { id: taskId },
          data,
        });
        await this.fieldStateService.recompute(tx, u);

        const audit = await tx.activityLog.create({
          data: {
            workspaceId: current.project.workspaceId,
            taskId: current.id,
            actorType: actor.type,
            actorId: actor.id,
            action: 'task:content_updated',
            payload: {
              changedFields,
              titleBeforeSha256: hasTitle ? digestText(current.title) : undefined,
              titleAfterSha256: hasTitle ? digestText(u.title) : undefined,
              descriptionBeforeSha256: hasDescription
                ? digestText(current.description)
                : undefined,
              descriptionAfterSha256: hasDescription
                ? digestText(u.description)
                : undefined,
              previousExecutionEpoch: current.executionEpoch,
              executionEpoch: u.executionEpoch,
            } as Prisma.InputJsonValue,
          },
          select: { id: true },
        });

        return {
          updated: u,
          projectId: current.projectId,
          auditEventId: audit.id,
        };
      },
      { timeout: 10_000, isolationLevel: 'ReadCommitted' },
    );

    this.kanbanService.notify(projectId, 'task:updated', updated);
    return { ...updated, auditEventId };
  }

  async updateMetadata(taskId: string, actor: Actor, dto: UpdateTaskMetadataDto) {
    const updates: Partial<{
      priority: string;
      dueDate: string | null;
      estimateHours: number | null;
      sprintId: string | null;
    }> = {};
    if (dto.priority !== undefined) updates.priority = dto.priority;
    if (dto.dueDate !== undefined) updates.dueDate = dto.dueDate;
    if (dto.estimateHours !== undefined) updates.estimateHours = dto.estimateHours;
    if (dto.sprintId !== undefined) updates.sprintId = dto.sprintId;

    if (Object.keys(updates).length === 0) {
      throw new BadRequestException(
        'At least one agent-safe metadata field is required (priority, dueDate, estimateHours, sprintId).',
      );
    }

    const task = await this.findOne(taskId);
    const project = await this.prisma.project.findUnique({
      where: { id: task.projectId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    const data: Prisma.TaskUncheckedUpdateInput = {};
    if (updates.priority !== undefined) data.priority = updates.priority;
    if (updates.dueDate !== undefined) data.dueDate = updates.dueDate;
    if (updates.estimateHours !== undefined) {
      data.estimateHours =
        updates.estimateHours != null
          ? new Prisma.Decimal(updates.estimateHours)
          : null;
    }
    if (updates.sprintId !== undefined) data.sprintId = updates.sprintId;

    const { updated, auditEventId } = await this.prisma.$transaction(
      async (tx) => {
        const u = await tx.task.update({
          where: { id: taskId },
          data: { ...data, executionEpoch: { increment: 1 } },
        });
        await this.fieldStateService.recompute(tx, u);
        const audit = await tx.activityLog.create({
          data: {
            workspaceId: project.workspaceId,
            taskId: task.id,
            actorType: actor.type,
            actorId: actor.id,
            action: 'task:updated',
            payload: updates as Prisma.InputJsonValue,
          },
          select: { id: true },
        });
        return { updated: u, auditEventId: audit.id };
      },
      { timeout: 10_000, isolationLevel: 'ReadCommitted' },
    );

    this.kanbanService.notify(project.id, 'task:updated', updated);
    return { ...updated, auditEventId };
  }

  async update(
    taskId: string,
    actor: Actor,
    updates: Partial<{
      title: string;
      description: string | null;
      priority: string;
      dueDate: string | null;
      estimateHours: number | null;
      sprintId: string | null;
    }>,
  ) {
    const task = await this.findOne(taskId);
    const project = await this.prisma.project.findUnique({
      where: { id: task.projectId },
    });

    const data: Prisma.TaskUncheckedUpdateInput = {};
    if (updates.title !== undefined) data.title = updates.title;
    if (updates.description !== undefined) data.description = updates.description;
    if (updates.priority !== undefined) data.priority = updates.priority;
    if (updates.dueDate !== undefined) data.dueDate = updates.dueDate;
    if (updates.estimateHours !== undefined) {
      data.estimateHours =
        updates.estimateHours != null
          ? new Prisma.Decimal(updates.estimateHours)
          : null;
    }
    if (updates.sprintId !== undefined) data.sprintId = updates.sprintId;

    const updated = await this.prisma.$transaction(
      async (tx) => {
        const u = await tx.task.update({
          where: { id: taskId },
          data: { ...data, executionEpoch: { increment: 1 } },
        });

        await this.fieldStateService.recompute(tx, u);

        if (project) {
          await tx.activityLog.create({
            data: {
              workspaceId: project.workspaceId,
              taskId: task.id,
              actorType: actor.type,
              actorId: actor.id,
              action: 'task:updated',
              payload: updates as Prisma.InputJsonValue,
            },
          });
        }

        return u;
      },
      { timeout: 10_000, isolationLevel: 'ReadCommitted' },
    );

    if (project) {
      this.kanbanService.notify(project.id, 'task:updated', updated);
    }

    return updated;
  }

  async delete(taskId: string, actor: Actor): Promise<void> {
    const task = await this.findOne(taskId);
    const project = await this.prisma.project.findUnique({
      where: { id: task.projectId },
    });

    // MUN-0040: a task that ever entered `in_progress` now has a
    // task_execution_state row, and that FK is deliberately `onDelete:
    // Restrict` (schema comment: append-only journal) — this is the DB
    // protecting the execution audit trail from disappearing under a task
    // delete, not something to route around. Surface it as a clear 409
    // instead of letting the raw Prisma P2003 through as an opaque 500.
    //
    // The `task:deleted` activity row is written BEFORE the delete, in the
    // same transaction. activity_log.task_id is `onDelete: SetNull`, so the
    // row survives the delete detached from the task. Writing it after the
    // delete (the old order) referenced a task that no longer existed and
    // failed with P2003 activity_log_task_id_fkey -> 500. A refused (409)
    // delete aborts the transaction, so no orphan audit row is left behind.
    await this.prisma.$transaction(async (tx) => {
      if (project) {
        await this.activityService.log(
          {
            workspaceId: project.workspaceId,
            taskId,
            actor,
            action: 'task:deleted',
            payload: { title: task.title },
          },
          tx,
        );
      }
      try {
        await tx.task.delete({ where: { id: taskId } });
      } catch (err) {
        if (isForeignKeyRestrictViolation(err)) {
          throw new ConflictException(
            'Task has recorded execution history and cannot be deleted',
          );
        }
        throw err;
      }
    });

    if (project) {
      this.kanbanService.notify(project.id, 'task:deleted', { taskId });
    }
  }

  // --- Checklist ---

  async addChecklistItem(taskId: string, dto: CreateChecklistItemDto) {
    await this.findOne(taskId); // verify task exists
    return this.prisma.taskChecklist.create({
      data: {
        taskId,
        text: dto.text,
        position: dto.position ?? null,
      },
    });
  }

  async toggleChecklistItem(taskId: string, itemId: string, checked: boolean) {
    const item = await this.prisma.taskChecklist.findFirst({
      where: { id: itemId, taskId },
    });
    if (!item) {
      throw new NotFoundException('Checklist item not found');
    }
    return this.prisma.taskChecklist.update({
      where: { id: itemId },
      data: { checked },
    });
  }

  async deleteChecklistItem(taskId: string, itemId: string): Promise<void> {
    const item = await this.prisma.taskChecklist.findFirst({
      where: { id: itemId, taskId },
    });
    if (!item) {
      throw new NotFoundException('Checklist item not found');
    }
    await this.prisma.taskChecklist.delete({ where: { id: itemId } });
  }

  async getChecklist(taskId: string, humanUserId?: string) {
    return this.prisma.taskChecklist.findMany({
      where: { taskId, ...(humanUserId ? { task: humanTaskWhere(humanUserId) } : {}) },
      orderBy: { position: { sort: 'asc', nulls: 'last' } },
    });
  }

  // --- Dependencies ---

  async addDependency(fromTaskId: string, dto: AddDependencyDto) {
    await this.findOne(fromTaskId);
    await this.findOne(dto.toTaskId);

    if (fromTaskId === dto.toTaskId) throw new BadRequestException('A task cannot depend on itself.');
    return this.prisma.$transaction(async (tx) => {
      // Serialize cycle/duplicate checks and inserts, including opposite edges.
      await tx.$executeRaw`LOCK TABLE task_dependencies IN SHARE ROW EXCLUSIVE MODE`;
      const existing = await tx.taskDependency.findFirst({
        where: { fromTaskId, toTaskId: dto.toTaskId, type: dto.type },
      });
      if (existing) return existing;
      if (dto.type === 'depends_on' || dto.type === 'blocks') {
        const source = dto.type === 'blocks' ? dto.toTaskId : fromTaskId;
        const target = dto.type === 'blocks' ? fromTaskId : dto.toTaskId;
        const reached = await tx.$queryRaw<Array<{ cycle: boolean }>>`
          WITH RECURSIVE edges(source, target) AS (
            SELECT CASE WHEN type = 'blocks' THEN to_task_id ELSE from_task_id END,
                   CASE WHEN type = 'blocks' THEN from_task_id ELSE to_task_id END
            FROM task_dependencies WHERE type IN ('depends_on', 'blocks')
          ), walk(id) AS (
            SELECT ${target}::uuid
            UNION SELECT edges.target FROM edges JOIN walk ON edges.source = walk.id
          ) SELECT EXISTS(SELECT 1 FROM walk WHERE id = ${source}::uuid) AS cycle`;
        if (reached[0]?.cycle) throw new ConflictException('Dependency would create a cycle.');
      }
      return tx.taskDependency.create({ data: { fromTaskId, toTaskId: dto.toTaskId, type: dto.type } });
    });
  }

  async removeDependency(depId: string, fromTaskId?: string): Promise<void> {
    const dep = await this.prisma.taskDependency.findUnique({ where: { id: depId } });
    if (!dep) {
      throw new NotFoundException('Dependency not found');
    }
    await this.prisma.taskDependency.delete({ where: { id: depId, ...(fromTaskId ? { fromTaskId } : {}) } });
  }

  async getDependencies(taskId: string, humanUserId?: string) {
    if (!humanUserId) return this.prisma.taskDependency.findMany({ where: { fromTaskId: taskId } });
    return this.prisma.$transaction(async (tx) => {
      await this.assertHumanDependencyRead(tx, taskId, humanUserId);
      return tx.taskDependency.findMany({ where: { fromTaskId: taskId } });
    }, { isolationLevel: 'RepeatableRead' });
  }

  private async assertHumanDependencyRead(tx: Prisma.TransactionClient, taskId: string, userId: string) {
    const root = await tx.task.findFirst({ where: { id: taskId, ...humanTaskWhere(userId) }, select: { id: true } });
    if (!root) throw new ForbiddenException('Human task read forbidden');
    const foreign = await tx.taskDependency.findFirst({
      where: { AND: [
        { OR: [{ fromTaskId: taskId }, { toTaskId: taskId }] },
        { OR: [
          { fromTask: { NOT: humanTaskWhere(userId) } },
          { toTask: { NOT: humanTaskWhere(userId) } },
        ] },
      ] }, select: { id: true },
    });
    if (foreign) throw new ForbiddenException('Human task read forbidden');
  }

  /**
   * MUN-0054 — every dependency edge touching this task, in BOTH directions,
   * with the counterpart task's status resolved.
   *
   * `getDependencies` above answers only `fromTaskId`, which is the right
   * answer to "what did someone record ON this task" and the wrong answer to
   * "is this task blocked": a `blocks` edge recorded on the blocker names the
   * blocked task in `toTaskId`, so a reader filtering on `fromTaskId` alone
   * sees an empty list for exactly the task that is blocked. That is the same
   * absent-reads-as-empty failure this task exists to close, one layer down —
   * so the readiness answer is computed here, over both columns, rather than
   * left to each caller to reassemble and get wrong in its own way.
   *
   * `status` of the counterpart is included because a dependency edge alone
   * does not say whether it still blocks: `depends_on` a task that is already
   * `done` is satisfied. A caller that receives only ids has to issue N more
   * requests, and an agent key would be refused on most of them.
   */
  async getDependencyGraph(taskId: string, agentId?: string, humanUserId?: string, readClient?: Prisma.TransactionClient): Promise<Array<{
    id: string; type: string; direction: "outgoing" | "incoming";
    fromTaskId: string; toTaskId: string; otherTaskId: string;
    otherTaskTitle: string | null; otherTaskTitleWithheld?: true; otherTaskStatus: string;
  }>> {
    if (humanUserId && !readClient) {
      return this.prisma.$transaction(async (tx) => {
        await this.assertHumanDependencyRead(tx, taskId, humanUserId);
        return this.getDependencyGraph(taskId, agentId, humanUserId, tx);
      }, { isolationLevel: 'RepeatableRead' });
    }
    if (!humanUserId) await this.findOne(taskId);
    const edges = await (readClient ?? this.prisma).taskDependency.findMany({
      where: { OR: [{ fromTaskId: taskId }, { toTaskId: taskId }] },
      include: {
        fromTask: { select: { id: true, title: true, status: true } },
        toTask: { select: { id: true, title: true, status: true } },
      },
    });

    // MUN-0055 (DEC-AUP-0033 R4a). `@AgentScope('task')` checks that the key
    // owns the task in the PATH; it says nothing about the counterpart at the
    // other end of an edge, whose title was returned in clear. So a key that
    // owned one task read the titles of tasks it did not own, one edge at a
    // time — the same plaintext the field-change read above stopped handing
    // out, through a different door. The counterpart's STATUS stays: it is not
    // free text and `getReadiness` below is computed from it. Human reads additionally require membership for both dependency endpoints
    // in one transaction snapshot; agent title withholding remains unchanged.
    const ownedCounterparts = agentId
      ? await this.ownedAmong(
          agentId,
          edges.map((e) => (e.fromTaskId === taskId ? e.toTaskId : e.fromTaskId)),
        )
      : null;

    return edges.map((e) => {
      const outgoing = e.fromTaskId === taskId;
      const other = outgoing ? e.toTask : e.fromTask;
      const withheld = ownedCounterparts !== null && !ownedCounterparts.has(other.id);
      return {
        id: e.id,
        type: e.type,
        direction: outgoing ? ('outgoing' as const) : ('incoming' as const),
        fromTaskId: e.fromTaskId,
        toTaskId: e.toTaskId,
        otherTaskId: other.id,
        otherTaskTitle: withheld ? null : other.title,
        ...(withheld ? { otherTaskTitleWithheld: true as const } : {}),
        otherTaskStatus: other.status,
      };
    });
  }

  /** MUN-0055: which of `ids` the agent owns — assigned or creator, the same
   *  filter every other agent-key read narrows by (agentOwnTaskWhere). */
  private async ownedAmong(agentId: string, ids: string[]): Promise<Set<string>> {
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.task.findMany({
      where: { id: { in: [...new Set(ids)] }, ...agentOwnTaskWhere(agentId) },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /**
   * MUN-0054 — the readiness question an executor actually asks, answered
   * server-side so it cannot be answered wrongly by omission client-side.
   *
   * An edge blocks this task when it is unsatisfied and points the blocking
   * way: `depends_on` recorded ON this task (outgoing), or `blocks` recorded on
   * another task and pointing AT this one (incoming). `related_to` and
   * `duplicates` are not blocking relations. An edge is satisfied once the
   * counterpart reaches a terminal status.
   */
  async getReadiness(taskId: string, agentId?: string, humanUserId?: string) {
    const edges = await this.getDependencyGraph(taskId, agentId, humanUserId);
    const SATISFIED = new Set(['done', 'cancelled', 'archived']);

    const blockedBy = edges.filter(
      (e) =>
        ((e.type === 'depends_on' && e.direction === 'outgoing') ||
          (e.type === 'blocks' && e.direction === 'incoming')) &&
        !SATISFIED.has(e.otherTaskStatus),
    );

    return {
      taskId,
      dependencyCount: edges.length,
      blockedBy,
      ready: blockedBy.length === 0,
    };
  }

  /**
   * MUN-0081 — bodyless assignee projection for a task the caller may read.
   *
   * Returns only `{ agentId, role, assignedAt }` rows from `task_agents`.
   * No agent name/model/capabilities and no API key fields — hygiene needs
   * claim detection, not a directory dump. Human JWT reads require membership
   * via `findOne`; agent keys are already narrowed by `@AgentScope('task')`.
   */
  async getAssignees(taskId: string, humanUserId?: string) {
    await this.findOne(taskId, humanUserId);
    return this.prisma.taskAgent.findMany({
      where: { taskId },
      select: { agentId: true, role: true, assignedAt: true },
      orderBy: { assignedAt: 'asc' },
    });
  }

  // --- Comments (via ActivityLog) ---

  async addComment(taskId: string, actor: Actor, body: string): Promise<void> {
    const task = await this.findOne(taskId);
    const project = await this.prisma.project.findUnique({
      where: { id: task.projectId },
    });
    if (!project) {
      throw new NotFoundException('Project not found');
    }

    await this.activityService.log({
      workspaceId: project.workspaceId,
      taskId,
      actor,
      action: 'comment',
      payload: { body },
    });
  }

  async getActivity(taskId: string, page: number, limit: number, humanUserId?: string) {
    return this.activityService.findForTask(taskId, page, limit, humanUserId);
  }

  /**
   * MUN-0070 — direct children of a parent task (`parentId = :taskId`).
   *
   * Parent readability uses the same gate as `findOne` / other `:taskId`
   * sub-routes. Agents that hold task scope on the parent receive the same
   * bodyless columns as the project index (`titleSha256`, no plain title or
   * description) for every direct child — enough to reconcile custody without
   * turning parent assignment into a free-text sibling dump. Humans receive
   * full child rows narrowed by `humanTaskWhere`.
   */
  async listChildren(parentId: string, humanUserId?: string) {
    await this.findOne(parentId, humanUserId);

    if (humanUserId) {
      const tasks = await this.prisma.task.findMany({
        where: { parentId, ...humanTaskWhere(humanUserId) },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      return {
        parentId,
        counted: TASK_CHILDREN_COUNTED,
        total: tasks.length,
        projection: 'full' as const,
        tasks,
      };
    }

    const rows = await this.prisma.task.findMany({
      where: { parentId },
      select: PROJECT_INDEX_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const tasks = rows.map(({ title, ...rest }) => ({
      ...rest,
      titleSha256: createHash('sha256').update(title, 'utf8').digest('hex'),
    }));
    return {
      parentId,
      counted: TASK_CHILDREN_COUNTED,
      total: tasks.length,
      projection: 'bodyless' as const,
      tasks,
    };
  }

  /** MUN-0078 — bodyless comment projection (action=comment only). */
  async getComments(taskId: string, page: number, limit: number, humanUserId?: string) {
    return this.activityService.findCommentsForTask(taskId, page, limit, humanUserId);
  }
}

function isForeignKeyRestrictViolation(err: unknown): boolean {
  if (err === null || err === undefined || typeof err !== 'object') return false;
  return (err as { code?: string }).code === 'P2003';
}
