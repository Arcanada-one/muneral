import { describe, expect, it } from 'vitest';
import { readActivity, readWorkspaces } from './read-contract';

const id = '11111111-1111-1111-1111-111111111111';
const createdAt = '2026-10-08T03:00:00.000+03:00';
const activity = { id, taskId: id, actorId: id, actorType: 'human', action: 'comment', createdAt };
const page = { total: 1, page: 1, limit: 20 };

describe('read contract Zod 4 compatibility', () => {
  it('preserves arbitrary values in an activity payload record', () => {
    const payload = { text: 'updated', flags: [true, null], details: { count: 2 } };
    expect(readActivity({ ...page, data: [{ ...activity, payload }] }).data[0]?.payload)
      .toEqual(payload);
  });

  it('keeps an omitted payload distinct from an explicit null', () => {
    const result = readActivity({ ...page, total: 2, data: [activity, { ...activity, payload: null }] });
    expect(result.data[0]).not.toHaveProperty('payload');
    expect(result.data[1]).toHaveProperty('payload', null);
  });

  it.each([42, 'updated', ['updated']])('rejects a non-record payload (%j)', (payload) => {
    expect(() => readActivity({ ...page, data: [{ ...activity, payload }] }))
      .toThrow('Activity response is unavailable: invalid response shape');
  });

  it('accepts the largest safe integer and rejects an unsafe total', () => {
    const safe = { ...page, data: [activity], total: Number.MAX_SAFE_INTEGER };
    expect(readActivity(safe).total).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => readActivity({ ...safe, total: Number.MAX_SAFE_INTEGER + 1 }))
      .toThrow('Activity response is unavailable: invalid response shape');
  });

  it('preserves persisted UUID shape and ISO timestamps with explicit offsets', () => {
    const workspace = { id, slug: 'workspace', name: 'Workspace', createdAt };
    expect(readWorkspaces([workspace])).toEqual([workspace]);
    expect(() => readWorkspaces([{ ...workspace, id: 'invalid' }])).toThrow('invalid response shape');
    expect(() => readWorkspaces([{ ...workspace, createdAt: '2026-10-08T03:00:00' }]))
      .toThrow('invalid response shape');
  });
});
