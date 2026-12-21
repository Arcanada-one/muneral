import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { CreateTaskDto } from './dto/create-task.dto.js';

/**
 * b0b8992f / TRIAL #58 — Printable non-whitespace ASCII token (1..200 chars),
 * aligned with draft-ietf-httpapi-idempotency-key-header-09 and Muneral's
 * MigrationIdempotencyRecord VARCHAR(200) bound.
 */
export const TASK_CREATE_IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,200}$/;

function extractSingleHeader(
  raw: string | string[] | undefined,
  headerName: string,
): string | null {
  if (raw === undefined) return null;
  if (Array.isArray(raw)) {
    throw new BadRequestException({
      type: 'https://muneral.com/problems/invalid-idempotency-key',
      title: 'Invalid Idempotency-Key header',
      status: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      detail: `Multiple ${headerName} headers are not permitted.`,
    });
  }
  const trimmed = raw.trim();
  if (!TASK_CREATE_IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
    throw new BadRequestException({
      type: 'https://muneral.com/problems/invalid-idempotency-key',
      title: 'Invalid Idempotency-Key header',
      status: 400,
      code: 'INVALID_IDEMPOTENCY_KEY',
      detail: `${headerName} must be 1..200 printable non-whitespace ASCII characters.`,
    });
  }
  return trimmed;
}

export function parseTaskCreateIdempotencyKey(
  primaryHeader?: string | string[],
  legacyHeader?: string | string[],
): string | null {
  const primary = extractSingleHeader(primaryHeader, 'Idempotency-Key');
  const legacy = extractSingleHeader(legacyHeader, 'X-Idempotency-Key');
  if (primary && legacy && primary !== legacy) {
    throw new BadRequestException({
      type: 'https://muneral.com/problems/idempotency-key-header-conflict',
      title: 'Conflicting Idempotency-Key headers',
      status: 400,
      code: 'IDEMPOTENCY_KEY_HEADER_CONFLICT',
      detail: 'Idempotency-Key and X-Idempotency-Key headers must match when both are provided.',
    });
  }
  return primary ?? legacy;
}

export function computeTaskCreateRequestDigest(dto: CreateTaskDto): string {
  const canonical = {
    projectId: dto.projectId,
    sprintId: dto.sprintId ?? null,
    parentId: dto.parentId ?? null,
    title: dto.title,
    description: dto.description ?? null,
    status: dto.status ?? 'todo',
    priority: dto.priority ?? 'medium',
    dueDate: dto.dueDate ?? null,
    estimateHours: dto.estimateHours != null ? Number(dto.estimateHours) : null,
    contractDigest: dto.contractDigest ?? null,
    tags: dto.tags ? [...dto.tags].sort() : [],
  };
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function idempotencyPayloadMismatchException(
  idempotencyKey: string,
): UnprocessableEntityException {
  return new UnprocessableEntityException({
    type: 'https://muneral.com/problems/idempotency-payload-mismatch',
    title: 'Idempotency payload mismatch',
    status: 422,
    code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
    detail: `Idempotency-Key "${idempotencyKey}" was already used with a different task creation payload.`,
  });
}
