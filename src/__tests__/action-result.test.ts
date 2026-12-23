import { describe, it, expect, vi, beforeEach } from 'vitest';

const refresh = vi.fn();
vi.mock('next/cache', () => ({ refresh: () => refresh() }));
vi.mock('../lib/app-log', () => ({ logError: vi.fn(), logEvent: vi.fn() }));
vi.mock('../lib/request-context', () => ({ requestContext: async () => ({}) }));

const { toResult } = await import('../lib/action-result');
const { UserError } = await import('../lib/user-error');

beforeEach(() => {
  refresh.mockReset();
});

describe('toResult', () => {
  // The page kept the version that had just been refused, so pressing again
  // was refused again, for as long as somebody kept pressing.
  it('brings the current page back with a conflict', async () => {
    const result = await toResult(async () => {
      throw new UserError('error.conflict');
    });
    expect(result).toEqual({ ok: false, error: 'error.conflict', vars: undefined });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('leaves the page alone for any other refusal, and for a success', async () => {
    await toResult(async () => {
      throw new UserError('error.forbidden');
    });
    await toResult(async () => {});
    expect(refresh).not.toHaveBeenCalled();
  });

  it('still reports the conflict where there is no page to refresh', async () => {
    refresh.mockImplementation(() => {
      throw new Error('refresh can only be called from a Server Action');
    });
    await expect(
      toResult(async () => {
        throw new UserError('error.conflict');
      })
    ).resolves.toMatchObject({ ok: false, error: 'error.conflict' });
  });
});
