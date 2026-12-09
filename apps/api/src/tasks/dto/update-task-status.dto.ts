import { IsIn, IsInt, IsOptional, Min } from 'class-validator';
import { TASK_STATUSES } from '@muneral/types';
import type { TaskStatus } from '@muneral/types';

export class UpdateTaskStatusDto {
  @IsIn(TASK_STATUSES)
  status: TaskStatus;

  /** Optional R2 execution-epoch precondition for conditional single-winner CAS. */
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedExecutionEpoch?: number;
}
