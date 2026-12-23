import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
  UseInterceptors,
  Req,
  HttpCode,
  HttpStatus,
  Headers,
  Res,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { TasksService } from './tasks.service.js';
import {
  resolveActiveStatusThresholds,
  ThresholdValidationError,
} from './active-status-staleness.report.js';
import {
  resolveStatusTransitionWindow,
  WindowValidationError as StatusTransitionWindowValidationError,
} from './status-transition-counts.report.js';
import {
  resolveTransitionReportWindow,
  WindowValidationError as TransitionReportWindowValidationError,
} from './transition-report.report.js';
import { CreateTaskDto } from './dto/create-task.dto.js';
import { UpdateTaskStatusDto } from './dto/update-task-status.dto.js';
import { UpdateTaskMetadataDto } from './dto/update-task-metadata.dto.js';
import { UpdateTaskContentDto } from './dto/update-task-content.dto.js';
import { QueryTasksDto } from './dto/query-tasks.dto.js';
import {
  QueryTaskActivityDto,
  TASK_ACTIVITY_DEFAULT_LIMIT,
  assertActivityQueryKeys,
} from './dto/query-task-activity.dto.js';
import { QueryWorkspaceDigestDto } from './dto/query-workspace-digest.dto.js';
import { QueryWorkspaceDigestTransitionsDto } from './dto/query-workspace-digest-transitions.dto.js';
import {
  DigestTransitionWindowError,
} from './workspace-digest-transitions.report.js';
import { AddDependencyDto } from './dto/add-dependency.dto.js';
import { CreateChecklistItemDto } from './dto/create-checklist-item.dto.js';
import { AddCommentDto } from './dto/add-comment.dto.js';
import { parseTaskCreateIdempotencyKey } from './task-create-idempotency.js';
import { JwtOrApiKeyGuard } from '../auth/guards/jwt-or-api-key.guard.js';
import { AgentTaskScopeGuard } from '../auth/guards/agent-task-scope.guard.js';
import { HumanTaskReadGuard } from '../auth/guards/human-task-read.guard.js';
import type { AgentScopeContext } from '../auth/guards/agent-task-scope.guard.js';
import { AgentScope } from '../auth/agent-scope.decorator.js';
import { ProjectReadTaskMetadata } from '../auth/project-read-task-metadata.decorator.js';
import { ActorInterceptor } from '../common/interceptors/actor.interceptor.js';
import type { Actor } from '@muneral/types';
import { FieldChangesService } from './field-state/field-changes.service.js';
import { TaskStalenessService } from '../execution-authority/task-staleness.service.js';
import { TaskRedactionService } from './redactions/task-redaction.service.js';
import { RedactFieldDto } from './redactions/redact-field.dto.js';
import { TaskEvidenceService } from './evidence/task-evidence.service.js';
import { AttachEvidenceDto } from './evidence/attach-evidence.dto.js';

type AuthRequest = Request & {
  actor: Actor;
  agentScope?: AgentScopeContext;
  projectTaskMetadataRead?: {
    projectId: string;
    grant: import('../auth/project-read-grants.js').ProjectReadGrantEntry;
  };
};

/**
 * Tasks CRUD with status state machine, checklists, dependencies, comments.
 * Field-change tracking endpoints are in FieldChangesController (API-key auth).
 *
 * MUN-0043 — authentication here used to be JWT-only, so an agent holding a
 * perfectly valid `mun_sk_` key was answered 401 on every route, including
 * reading the task it had just been assigned and moving it along. That pushed
 * automated executors onto a human's 15-minute access token, which is both a
 * worse credential to hand an unattended process and one that expires under it.
 *
 * The guard pair below is an ALLOWLIST, not a widening: `JwtOrApiKeyGuard`
 * accepts either credential, and `AgentTaskScopeGuard` then refuses an API key
 * on every route that is not explicitly marked `@AgentScope(...)`. The one
 * additional project-grant path is the explicit metadata marker on `findOne`;
 * it returns only a narrow task projection. Routes with no scope marker —
 * delete and checklist writes — stay exactly as JWT-only as they
 * were; the only visible difference is that a valid key is now told 403
 * instead of 401. MUN-0077 adds `PATCH /tasks/:taskId` under `'task'` for
 * agent-safe metadata only (not title/status). MUN-0080 scopes
 * `GET …/checklist` read-only (`'task'`).
 *
 * MUN-0047 — `GET /tasks/:taskId/activity` is scoped the same way (below).
 * Before this, `POST /tasks/:taskId/comments` (MUN-0046) was write-only to an
 * agent key: the comment landed in the ActivityLog but no route an agent key
 * could reach ever read it back — `getActivity` was unmarked (403). A write no
 * writer can read back is not an audit trail. Deliberately reused `'task'`,
 * not a new kind: reading a task's history requires the same assignment
 * `findOne` already requires, and `ActivityService.findForTask` returns full
 * `ActivityLog` rows including `payload.body` for a `comment` action.
 *
 * MUN-0078 — `GET /tasks/:taskId/comments` is the bodyless comment collection
 * agents need without scraping mixed activity. Same `'task'` scope; response
 * projects only id/createdAt/actorType/actorId/body.
 *
 * MUN-0045 — `POST /tasks` (`create`) is one exception: it is marked
 * `@AgentScope('project-write')`, because task creation with a `mun_sk_` key
 * was blocked entirely (403, unmarked route) and AUP-E30 needs an agent to be
 * able to register its own work. The scope binds the key to projects inside
 * its own workspace — see the decorator's doc comment for what it does and
 * does not grant.
 *
 * MUN-0046 — `POST /tasks/:taskId/comments` is the other: it carried the SAME
 * omission MUN-0045 fixed on `POST /tasks` (measured live: 403 "not available
 * to an agent API key", the unmarked-route default-deny, not a permissions
 * decision). Marked `@AgentScope('task')` — the same scope `findOne` and
 * `updateStatus` already use — because a comment, like a status move, is an
 * act on a specific task the agent must already be assigned to; there is no
 * body-carried project id here to invent a wider scope for; `'task'` is the
 * narrowest existing scope that fits. Authorship is unaffected — `AddCommentDto`
 * carries no actor field, and `req.actor` (via `ActorInterceptor`) is resolved
 * from the credential, never the body.
 *
 * MUN-0054 — `PATCH /tasks/:taskId/status` moves from `'task'` to its own
 * scope `'task-status'` (creator or executor assignment): see the handler.
 *
 * A2-274 — `POST /tasks/:taskId/evidence` is the fourth, with the matching
 * read `GET /tasks/:taskId/evidence`. Both are marked `'task-evidence'`; the
 * write additionally refuses a JWT, because the record names the AGENT that
 * attached it and a human has no agent id (see `agentKeyRequired`).
 *
 * MUN-0049 — `POST /tasks/:taskId/redactions` is the third write. It is marked
 * with its OWN scope, `'task-redaction'`, rather than reusing `'task'`: the
 * assignment check is the same, but a route that rewrites a title is a
 * different kind of act from a comment or a status move, and naming it in the
 * allowlist keeps it revocable on its own. The body never carries the secret —
 * see `TaskRedactionService`.
 *
 * MUN-0081 — `GET /tasks/:taskId/assignees` is the bodyless assignment
 * collection. `POST /agents/tasks/:taskId/assign` could write `task_agents`,
 * and `GET /agents/tasks` listed only the caller's own rows, but no task-scoped
 * read returned who is assigned to a task the key can already `GET`. Marked
 * `@AgentScope('task')` — same refusal shape as `findOne` / `getActivity`.
 * Projection is `{ agentId, role, assignedAt }` only (no API key material).
 */
@Controller('tasks')
@UseGuards(JwtOrApiKeyGuard, AgentTaskScopeGuard, HumanTaskReadGuard)
@UseInterceptors(ActorInterceptor)
export class TasksController {
  constructor(
    private readonly tasksService: TasksService,
    private readonly fieldChangesService: FieldChangesService,
    private readonly stalenessService: TaskStalenessService,
    private readonly redactionService: TaskRedactionService,
    private readonly evidenceService: TaskEvidenceService,
  ) {}

  /** Creatable by an agent's API key inside its own workspace (MUN-0045) or by
   *  a JWT. `dto.projectId` is what the guard checks: a project outside the
   *  agent's workspace is refused before the handler runs. Authorship comes
   *  from `req.actor`, resolved server-side from the credential — the DTO has
   *  no field a caller could use to claim a different principal. */
  @Post()
  @AgentScope('project-write')
  async create(
    @Req() req: AuthRequest,
    @Body() dto: CreateTaskDto,
    @Headers('idempotency-key') idempotencyKeyHeader?: string | string[],
    @Headers('x-idempotency-key') xIdempotencyKeyHeader?: string | string[],
    @Res({ passthrough: true }) res?: Response,
  ) {
    const idempotencyKey = parseTaskCreateIdempotencyKey(
      idempotencyKeyHeader,
      xIdempotencyKeyHeader,
    );
    const { task, isReplay } = await this.tasksService.createWithIdempotency(
      req.actor,
      dto,
      idempotencyKey,
    );
    if (idempotencyKey && res) {
      res.setHeader('Idempotency-Key', idempotencyKey);
    }
    if (isReplay) {
      res?.status(HttpStatus.OK);
      res?.setHeader('Idempotency-Replayed', 'true');
      return { ...task, is_replay: true };
    }
    res?.status(HttpStatus.CREATED);
    return task;
  }

  // Declared BEFORE `@Get(':taskId')`: Nest matches in declaration order, so
  // the parameterised route would otherwise swallow this one and treat the
  // empty path segment as a task id.
  @Get()
  query(@Query() dto: QueryTasksDto, @Req() req: AuthRequest) {
    return this.tasksService.query(dto, req.actor.id);
  }

  /**
   * MUN-0069 — transition-sourced workspace digest counts.
   *
   * Declared BEFORE `@Get('digest')` and `@Get(':taskId')` so Nest does not
   * treat `digest/transitions` as a task id or as the plain digest route.
   * Same workspace-digest grant as A2-284; does not invent a second grant list.
   */
  @Get('digest/transitions')
  @AgentScope('workspace-digest')
  digestTransitions(
    @Req() req: AuthRequest,
    @Query() dto: QueryWorkspaceDigestTransitionsDto,
  ) {
    const scope = req.agentScope;
    if (
      !scope ||
      scope.kind !== 'workspace-digest' ||
      !scope.workspaceDigestGrant ||
      !scope.workspaceId
    ) {
      throw new ForbiddenException(
        'The workspace task digest is available only to an agent API key holding a digest grant (A2-284).',
      );
    }
    try {
      return this.tasksService.digestTransitionsForWorkspace(
        scope.workspaceId,
        scope.agentId,
        scope.workspaceDigestGrant,
        dto,
      );
    } catch (err) {
      if (err instanceof DigestTransitionWindowError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
  }

  /**
   * A2-284 — the workspace task digest, for an agent key holding a grant.
   *
   * Declared with the other literal path BEFORE `@Get(':taskId')`, for the
   * reason stated there: Nest matches in declaration order and the
   * parameterised route would otherwise swallow `digest` as a task id.
   *
   * Agent keys only, by the same shape `indexForProject` uses: a JWT passes the
   * scope guard untouched (it is not what that guard bounds) and therefore
   * arrives here with no `agentScope`, which is refused. A human has
   * `GET /tasks`, narrowed to its current workspace memberships; serving both
   * credentials from one handler would mean one route with two answers, and the
   * narrow one would be the one easiest to lose in a later edit.
   */
  @Get('digest')
  @AgentScope('workspace-digest')
  digest(@Req() req: AuthRequest, @Query() dto: QueryWorkspaceDigestDto) {
    const scope = req.agentScope;
    if (
      !scope ||
      scope.kind !== 'workspace-digest' ||
      !scope.workspaceDigestGrant ||
      !scope.workspaceId
    ) {
      throw new ForbiddenException(
        'The workspace task digest is available only to an agent API key holding a digest grant (A2-284).',
      );
    }
    return this.tasksService.digestForWorkspace(
      scope.workspaceId,
      scope.agentId,
      scope.workspaceDigestGrant,
      dto,
    );
  }

  /**
   * MUN-0064 — exact-task identity without returning the task card. The existing
   * `task` guard retains the same creator/assignment/workspace boundary as the
   * other task reads; ordinary authentication bookkeeping remains unchanged.
   * Declared BEFORE `@Get(':taskId')` so the literal `/identity` segment is not
   * swallowed by the parameterised card route.
   */
  @Get(':taskId/identity')
  @AgentScope('task')
  getIdentity(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.findIdentity(
      taskId,
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }

  /**
   * Readable by the assigned agent's API key (MUN-0043) or by a JWT.
   *
   * MUN-0054 — this route returns the task ROW and has never carried the task's
   * dependencies; they live in `task_dependencies`, a separate table reached
   * through the routes below. That was not written down anywhere, and the
   * shape of the answer does not reveal it: an executor read this response,
   * found no dependency key, applied the ordinary `.get('dependencies') or []`,
   * and reported 254 `todo` tasks ready — including tasks it had itself
   * measured as blocked an hour before. Absence read as emptiness, which is
   * the "not measured read as pass" failure the program forbids outright.
   *
   * The response therefore carries `X-Muneral-Dependencies`, naming the route
   * that does answer the question. A consumer that ignores it is no worse off
   * than before; a consumer that checks it cannot mistake this route's silence
   * for "no dependencies", because the silence now says where to look. A
   * header rather than a body field on purpose: the body is the persisted task
   * row, byte-compared against the ETag computed from field versions, and
   * adding a non-column key to it would put a value in the document that no
   * field version covers.
   */
  @Get(':taskId')
  @AgentScope('task')
  @ProjectReadTaskMetadata()
  async findOne(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (req.projectTaskMetadataRead) {
      const scope = req.agentScope;
      if (
        req.actor.type !== 'agent' ||
        !scope ||
        scope.kind !== 'task' ||
        scope.agentId !== req.actor.id ||
        !scope.workspaceId
      ) {
        throw new ForbiddenException('Project task metadata grant context is required.');
      }
      return this.tasksService.findOneForProjectReadGrant(
        taskId,
        req.projectTaskMetadataRead.projectId,
        scope.workspaceId,
        scope.agentId,
        req.projectTaskMetadataRead.grant,
      );
    }

    const task = await this.tasksService.findOne(taskId, req.actor.type === 'human' ? req.actor.id : undefined);

    // MUN-0054: set before the 304 branch, so a conditional request that gets
    // no body is told this too — a poller on the ETag loop is exactly the
    // consumer most likely to never see a 200 again.
    res.setHeader(
      'X-Muneral-Dependencies',
      `not-in-body; see /tasks/${taskId}/readiness`,
    );

    // Bind the validator to contract/project custody in this exact response row.
    // Pointer CAS does not update the ordinary field-state versions.
    const etag = await this.fieldChangesService.computeTaskEtag(taskId, task.contractDigest, task.projectId);
    if (etag) {
      const etagValue = `"${etag}"`;
      res.setHeader('ETag', etagValue);

      if (ifNoneMatch && ifNoneMatch === etagValue) {
        // `res.status(304)` and RETURN, rather than `.status(304).end()`.
        // `@Res({ passthrough: true })` leaves Nest in charge of finishing the
        // response, so ending it here by hand means the interceptor chain runs
        // against a socket that is already closed and throws `Cannot remove
        // headers after they are sent to the client` into ExceptionsHandler.
        // The 304 still reached the client, so the suite stayed green and the
        // throw only ever showed up as a logged ERROR — which is why this
        // survived from MUN-0018 until a test finally exercised the branch.
        res.status(304);
        return;
      }
    }

    return task;
  }

  /**
   * A JWT sees the project's tasks. An agent key sees the tasks in that project
   * it is assigned to — the narrowing happens in the service, from the scope the
   * guard resolved, so a handler that forgets to pass it cannot accidentally
   * return the whole board.
   */
  @Get('project/:projectId')
  @AgentScope('project')
  findByProject(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
  ) {
    return this.tasksService.findByProject(projectId, req.agentScope?.agentId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  /**
   * MUN-0052 (DEC-AUP-0029) — a project's task index for an agent key named in
   * `project-read-grants.ts`: every task's id, parent, status, priority, actor
   * type, timestamps and title hash, plus `total`, what it counts, and the id of
   * the activity row this read wrote. The guard answers 404 to a key without a
   * live grant, exactly as to a project outside its workspace.
   *
   * A JWT is refused here: a user already has the full list on the route above,
   * and an index that a missing scope would silently serve unnarrowed is the
   * failure mode the allowlist exists to prevent.
   */
  @Get('project/:projectId/index')
  @AgentScope('project-index')
  indexForProject(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
  ) {
    const scope = req.agentScope;
    if (!scope || scope.kind !== 'project-index' || !scope.projectReadGrant) {
      throw new ForbiddenException('The task index is available only to an agent API key holding a read grant (MUN-0052).');
    }
    return this.tasksService.indexForProject(projectId, scope.agentId, scope.projectReadGrant);
  }

  /**
   * MUN-0067 — active-status staleness report (bodyless index fields only).
   *
   * Same project-index grant as `GET .../index`. Ages in_progress/review/blocked
   * by generatedAt vs updatedAt into soft/hard buckets. Never PATCHes status.
   * Optional `softDays` / `hardDays` (defaults 3 / 14) reject invalid scalars
   * with HTTP 400 (MUN-0065 threshold-validation intent; does not reopen PR261).
   */
  @Get('project/:projectId/active-status-staleness')
  @AgentScope('project-index')
  getActiveStatusStalenessReport(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const scope = req.agentScope;
    if (!scope || scope.kind !== 'project-index' || !scope.projectReadGrant) {
      throw new ForbiddenException(
        'The active-status staleness report is available only to an agent API key holding a read grant (MUN-0052/MUN-0067).',
      );
    }
    let thresholds;
    try {
      thresholds = resolveActiveStatusThresholds(query);
    } catch (err) {
      if (err instanceof ThresholdValidationError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return this.tasksService.activeStatusStalenessForProject(
      projectId,
      scope.agentId,
      scope.projectReadGrant,
      thresholds,
    );
  }

  /**
   * MUN-0075 — status-transition counts (activity_log `task:status_changed`).
   *
   * Same project-index grant as `GET .../index`. Required half-open UTC window
   * via `startInclusiveUtc` / `endExclusiveUtc`. Invalid windows → HTTP 400.
   * Never PATCHes status. rates/comparability stay NOT_MEASURED.
   */
  @Get('project/:projectId/status-transition-counts')
  @AgentScope('project-index')
  getStatusTransitionCounts(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const scope = req.agentScope;
    if (!scope || scope.kind !== 'project-index' || !scope.projectReadGrant) {
      throw new ForbiddenException(
        'The status-transition counts report is available only to an agent API key holding a read grant (MUN-0052/MUN-0075).',
      );
    }
    let window;
    try {
      window = resolveStatusTransitionWindow(query);
    } catch (err) {
      if (err instanceof StatusTransitionWindowValidationError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return this.tasksService.statusTransitionCountsForProject(
      projectId,
      scope.agentId,
      scope.projectReadGrant,
      window,
    );
  }

  /**
   * MUN-0076 — transition report (statusCounts + task:status_changed edges).
   *
   * Same project-index grant as `GET .../index`. Required half-open UTC window
   * via `startInclusiveUtc` / `endExclusiveUtc`. Invalid windows → HTTP 400.
   * Never PATCHes status. rates/comparability stay NOT_MEASURED.
   */
  @Get('project/:projectId/transition-report')
  @AgentScope('project-index')
  getTransitionReport(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const scope = req.agentScope;
    if (!scope || scope.kind !== 'project-index' || !scope.projectReadGrant) {
      throw new ForbiddenException(
        'The transition report is available only to an agent API key holding a read grant (MUN-0052/MUN-0076).',
      );
    }
    let window;
    try {
      window = resolveTransitionReportWindow(query);
    } catch (err) {
      if (err instanceof TransitionReportWindowValidationError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return this.tasksService.transitionReportForProject(
      projectId,
      scope.agentId,
      scope.projectReadGrant,
      window,
    );
  }

  /**
   * MUN-0040: turns "this task has been in_progress too long" into a number.
   * Tri-valued on purpose — `not_measured` for any in_progress task with no
   * MUN-0020 execution-authority recording is never reported as healthy or
   * stalled (see TaskStalenessService header). Same agent-key narrowing as
   * `findByProject` above, for the same cross-tenant reason (MUN-0043).
   *
   * MUN-0065: optional `thresholdHours` must be a single positive finite
   * number of hours. Invalid scalars (NaN/Infinity/blank/zero/negative/
   * repeated/structured/overflowing) return HTTP 400 before evaluation so
   * they never produce a false healthy/stalled report.
   */
  @Get('project/:projectId/staleness')
  @AgentScope('project')
  getStalenessReport(
    @Param('projectId') projectId: string,
    @Req() req: AuthRequest,
    @Query() query: Record<string, unknown>,
  ) {
    const thresholdKeys = Object.keys(query).filter(
      (key) => key === 'thresholdHours' || key.startsWith('thresholdHours['),
    );
    if (thresholdKeys.some((key) => key !== 'thresholdHours')) {
      throw new BadRequestException(
        'thresholdHours must be a single positive finite number of hours.',
      );
    }

    const rawThreshold = query.thresholdHours;
    let thresholdMs: number | undefined;
    if (rawThreshold !== undefined) {
      if (
        typeof rawThreshold !== 'string' ||
        !/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rawThreshold.trim())
      ) {
        throw new BadRequestException(
          'thresholdHours must be a single positive finite number of hours.',
        );
      }
      const hours = Number(rawThreshold.trim());
      thresholdMs = hours * 3_600_000;
      if (
        !Number.isFinite(hours) ||
        hours <= 0 ||
        !Number.isFinite(thresholdMs) ||
        thresholdMs <= 0
      ) {
        throw new BadRequestException(
          'thresholdHours must be a single positive finite number of hours.',
        );
      }
    }

    return this.stalenessService.reportForProject(
      projectId,
      thresholdMs,
      req.agentScope?.agentId,
      undefined,
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }

  /** Transitionable by an agent's API key or by a JWT.
   *
   *  MUN-0054 — scoped `'task-status'`, no longer `'task'`. Under `'task'`
   *  (MUN-0043) the key needed a `task_agents` row, and a task the agent
   *  itself CREATED through `POST /tasks` (MUN-0045) never gets one: measured
   *  live, every work item the fleet registered on 2026-09-13 answered 403
   *  "not assigned" to the key that created it and stayed `todo` after its
   *  work was merged and deployed. `'task-status'` admits the creator
   *  (`created_by_id` + `actor_type = 'agent'`, both recorded server-side from
   *  the credential) or an `executor` assignment, inside the agent's own
   *  workspace, and nothing else — a lead/reviewer assignment no longer moves
   *  a card. The state machine, the activity log and the actor recorded on it
   *  are unchanged: `ActorInterceptor` resolves the key to an `agent` actor,
   *  the service holds every caller to `TASK_TRANSITIONS` (no `done` without
   *  `review`), and a same-status repeat answers 200 `idempotent: true`
   *  without writing — see `TasksService.updateStatus`. */
  @Patch(':taskId/status')
  @AgentScope('task-status')
  updateStatus(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: UpdateTaskStatusDto,
  ) {
    return this.tasksService.updateStatus(taskId, req.actor, dto);
  }

  /** MUN-0077 — agent-safe metadata only (priority / dueDate / estimateHours /
   *  sprintId). Title, description and status are refused by the DTO whitelist
   *  (`forbidNonWhitelisted`); status moves stay on `PATCH .../status`. Scoped
   *  `'task'` — creator or assigned agent in the key's own workspace (same
   *  own-task predicate as GET/comment). Returns the updated task plus
   *  `auditEventId` of the `task:updated` activity row. */
  /** MUN-0085 — audited title/description edit with optional CAS
   *  `expectedExecutionEpoch`. Scoped `'task-status'` (creator or executor
   *  assignment inside caller workspace; human owner/manager/developer JWT
   *  verified inside the transaction). Keeps `PATCH /tasks/:taskId` MUN-0077
   *  metadata contract unchanged. */
  @Patch(':taskId/content')
  @AgentScope('task-status')
  updateContent(
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: UpdateTaskContentDto,
  ) {
    return this.tasksService.updateContent(taskId, req.actor, dto);
  }

  @Patch(':taskId')
  @AgentScope('task')
  updateMetadata(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: UpdateTaskMetadataDto,
  ) {
    return this.tasksService.updateMetadata(taskId, req.actor, dto);
  }

  /** MUN-0049. Removes one secret-shaped span, named by scanner rule and
   *  sha256, from the title or description. 201 with the record on the first
   *  call, 200 `idempotent: true` on a repeat, 409 `SPAN_NOT_FOUND` when the
   *  hash is not in the current value. Reachable by the assigned agent's API
   *  key (`'task-redaction'` scope) or by a JWT; attributed to `req.actor`. */
  @Post(':taskId/redactions')
  @AgentScope('task-redaction')
  async redact(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: RedactFieldDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { statusCode, body } = await this.redactionService.redact(taskId, req.actor, dto);
    res.status(statusCode);
    return body;
  }

  /** A2-274 (MUN-EVIDENCE). Attaches one artefact — `{uri, sha256, contentType}`
   *  — to the work item: WorkItemEvidenceAttachment/v1. 201 with the record the
   *  first time a digest is attached, 200 `idempotent: true` when the same
   *  claim is repeated (the retry of an unattended executor is the normal case,
   *  not an error), 409 `EVIDENCE_DIGEST_CONFLICT` when the same digest is
   *  re-attached under a different uri or media type, 400 with a `code` for a
   *  malformed value. Reachable by the agent that created the task or is
   *  assigned to it (`'task-evidence'`); a JWT is refused here and only here
   *  (403 `EVIDENCE_AGENT_KEY_REQUIRED`) — it reads the list below.
   *
   *  The server records a CLAIM: it never fetches the uri and never checks that
   *  the bytes there hash to `sha256`. */
  @Post(':taskId/evidence')
  @AgentScope('task-evidence')
  async attachEvidence(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: AttachEvidenceDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { statusCode, body } = await this.evidenceService.attach(taskId, req.actor, dto);
    res.status(statusCode);
    return body;
  }

  /** A2-274. The evidence attached to this work item, oldest first, each record
   *  carrying its `sha256`. Readable by the same agent key that may attach
   *  (`'task-evidence'`) and by a JWT, which is what the dashboard uses. */
  @Get(':taskId/evidence')
  @AgentScope('task-evidence')
  listEvidence(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.evidenceService.list(taskId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  @Delete(':taskId')
  @HttpCode(HttpStatus.NO_CONTENT)
  delete(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.delete(taskId, req.actor);
  }

  // --- Checklist ---

  /**
   * MUN-0080 — agent-readable checklist for a task the key can already read.
   * Marked `@AgentScope('task')` so a `mun_sk_` key is not refused by the
   * MUN-0043 allowlist. POST/PATCH/DELETE checklist routes stay unmarked
   * (JWT-only writes).
   */
  @Get(':taskId/checklist')
  @AgentScope('task')
  getChecklist(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.getChecklist(taskId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  @Post(':taskId/checklist')
  addChecklistItem(
    @Param('taskId') taskId: string,
    @Body() dto: CreateChecklistItemDto,
  ) {
    return this.tasksService.addChecklistItem(taskId, dto);
  }

  @Patch(':taskId/checklist/:itemId')
  toggleChecklistItem(
    @Param('taskId') taskId: string,
    @Param('itemId') itemId: string,
    @Body() body: { checked: boolean },
  ) {
    return this.tasksService.toggleChecklistItem(taskId, itemId, body.checked);
  }

  @Delete(':taskId/checklist/:itemId')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteChecklistItem(
    @Param('taskId') taskId: string,
    @Param('itemId') itemId: string,
  ) {
    return this.tasksService.deleteChecklistItem(taskId, itemId);
  }

  // --- Children (MUN-0070) ---

  /**
   * MUN-0070 — direct children of this task (`parentId = :taskId`).
   *
   * Scoped `'task'`: the same assignment/membership gate as `findOne`. Agent
   * keys receive bodyless rows (`titleSha256`); human JWTs receive full rows
   * narrowed by workspace membership. Does not PATCH statuses.
   */
  @Get(':taskId/children')
  @AgentScope('task')
  listChildren(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.listChildren(
      taskId,
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }

  // --- Assignees ---

  /**
   * MUN-0081 — list assignees for a task the key can already read.
   *
   * Bodyless projection over `task_agents`:
   * `[{ agentId, role, assignedAt }, ...]` (oldest assignment first).
   * Same `'task'` scope (and therefore the same 403 shape) as
   * `GET /tasks/:taskId` / `GET .../activity` / `POST .../comments`.
   */
  @Get(':taskId/assignees')
  @AgentScope('task')
  getAssignees(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.getAssignees(
      taskId,
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }

  // --- Dependencies ---

  /** Readable by the assigned agent's API key (MUN-0054) or by a JWT.
   *  Scoped `'task'` — the same assignment `findOne` and `updateStatus` already
   *  require; reading which tasks block the one you are assigned to is part of
   *  reading that task, not a wider grant. Human JWT reads require workspace membership. */
  @Get(':taskId/dependencies')
  @AgentScope('task')
  getDependencies(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.getDependencies(taskId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  /** MUN-0054 — both directions plus the counterpart's status. See
   *  `getDependencyGraph`: filtering on `fromTaskId` alone returns an empty
   *  list for precisely the tasks that are blocked. */
  @Get(':taskId/dependency-graph')
  @AgentScope('task')
  getDependencyGraph(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    // MUN-0055: the agent id narrows the COUNTERPART's free text, not the edge
    // list. Human workspace membership is checked separately.
    return this.tasksService.getDependencyGraph(taskId, req.agentScope?.agentId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  /** MUN-0054 — the readiness verdict, computed server-side.
   *
   *  This route exists because the failure it closes was not a missing datum
   *  but a missing ANSWER: an executor read `GET /tasks/:id`, found no
   *  dependency key, applied `.get('dependencies') or []`, and called 254
   *  `todo` tasks ready — including ones it had itself measured blocked an hour
   *  earlier. `ready` here is a value the server computed, so an executor never
   *  has to infer readiness from the absence of a field. */
  @Get(':taskId/readiness')
  @AgentScope('task')
  getReadiness(@Param('taskId') taskId: string, @Req() req: AuthRequest) {
    return this.tasksService.getReadiness(taskId, req.agentScope?.agentId, req.actor.type === 'human' ? req.actor.id : undefined);
  }

  @Post(':taskId/dependencies')
  @AgentScope('task-dependency')
  addDependency(
    @Param('taskId') taskId: string,
    @Body() dto: AddDependencyDto,
  ) {
    return this.tasksService.addDependency(taskId, dto);
  }

  @Delete(':taskId/dependencies/:depId')
  @AgentScope('task-dependency')
  @HttpCode(HttpStatus.NO_CONTENT)
  removeDependency(@Param('taskId') taskId: string, @Param('depId') depId: string) {
    return this.tasksService.removeDependency(depId, taskId);
  }

  // --- Comments (activity log entries) ---

  /** Postable by the assigned agent's API key (MUN-0046) or by a JWT. Attributed
   *  to `req.actor`, resolved from the credential — the DTO carries no field a
   *  caller could use to claim a different principal. */
  @Post(':taskId/comments')
  @AgentScope('task')
  addComment(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Body() dto: AddCommentDto,
  ) {
    return this.tasksService.addComment(taskId, req.actor, dto.body);
  }

  /**
   * MUN-0078 — list comments for a task the key can read.
   *
   * Bodyless projection over `activity_log` rows with `action=comment`:
   * `{ data: [{ id, createdAt, actorType, actorId, body }], total, page, limit }`.
   * Same `'task'` scope (and therefore the same 403 shape) as
   * `GET /tasks/:taskId` / `GET .../activity` / `POST .../comments`.
   */
  @Get(':taskId/comments')
  @AgentScope('task')
  getComments(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Query('page') page = '1',
    @Query('limit') limit = '20',
  ) {
    return this.tasksService.getComments(
      taskId,
      parseInt(page, 10),
      parseInt(limit, 10),
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }

  /** Readable by the assigned agent's API key (MUN-0047) or by a JWT. Returns
   *  the full `ActivityLog` rows for the task, comment bodies included. The
   *  dedicated comments projection is `GET .../comments` (MUN-0078). */
  @Get(':taskId/activity')
  @AgentScope('task')
  getActivity(
    @Param('taskId') taskId: string,
    @Req() req: AuthRequest,
    @Query() query: QueryTaskActivityDto,
  ) {
    assertActivityQueryKeys(req.originalUrl ?? req.url);
    return this.tasksService.getActivity(
      taskId,
      query.page ?? 1,
      query.limit ?? TASK_ACTIVITY_DEFAULT_LIMIT,
      req.actor.type === 'human' ? req.actor.id : undefined,
    );
  }
}
