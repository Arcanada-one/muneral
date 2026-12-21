import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

/**
 * MUN-0085 — audited title/description content body for `PATCH /tasks/:taskId/content`.
 *
 * Strictly whitelisted: global `forbidNonWhitelisted` refuses status, priority,
 * projectId, parentId, contractDigest, actorId, and any other field with HTTP 400.
 * At least one of `title` or `description` is enforced in `TasksService.updateContent`.
 */
export class UpdateTaskContentDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(65536)
  description?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  expectedExecutionEpoch?: number;
}
