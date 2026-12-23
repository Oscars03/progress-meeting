/**
 * The store of people's Google refresh tokens.
 *
 * What is tested here is the part that is easy to get wrong twice: calendar.ts
 * keeps a client built from a stored token, so removing or replacing that token
 * has to drop the client as well. Deleting the row alone left the app reading
 * the calendar of somebody who had just disconnected, for as long as the cached
 * client lived.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const repo = vi.hoisted(() => ({
  find: vi.fn(),
  update: vi.fn(),
  insert: vi.fn(),
  remove: vi.fn(),
}));

const cache = vi.hoisted(() => ({ forgetClient: vi.fn() }));

vi.mock('@/lib/db/sheet-repo', () => ({
  SheetRepo: {
    find: repo.find,
    update: repo.update,
    insert: repo.insert,
    delete: repo.remove,
  },
}));

vi.mock('../lib/google/client-cache', () => ({ forgetClient: cache.forgetClient }));

vi.mock('@/lib/secret-box', () => ({
  encryptSecret: (s: string) => `enc:${s}`,
  decryptSecret: (s: string) => (s.startsWith('enc:') ? s.slice(4) : null),
}));

const { disconnect, getConnectedUserIds, getStoredToken, storeRefreshToken, tokenForGoogleAccount } =
  await import('../lib/google/tokens');
const { CALENDAR_SCOPES, DRIVE_SCOPES, IDENTITY_SCOPES, calendarAuthParams } = await import(
  '../lib/google/scopes'
);

const ROW = {
  id: 'tok1',
  user_id: 'u1',
  refresh_token: 'enc:old-token',
  scope: 'https://www.googleapis.com/auth/calendar',
  account_email: 'old@example.com',
  connected_at: '2026-01-01T00:00:00Z',
  row_version: 3,
  last_error: '',
};

beforeEach(() => {
  vi.clearAllMocks();
  repo.find.mockResolvedValue([ROW]);
});

describe('disconnect', () => {
  it('forgets the cached client as well as deleting the row', async () => {
    await disconnect('u1');

    expect(repo.remove).toHaveBeenCalledWith('google_tokens', 'tok1', 3, 'u1');
    expect(cache.forgetClient).toHaveBeenCalledWith('u1');
  });

  it('does nothing for somebody who was never connected', async () => {
    repo.find.mockResolvedValue([]);

    await disconnect('nobody');

    expect(repo.remove).not.toHaveBeenCalled();
  });
});

describe('storeRefreshToken', () => {
  const SCOPE = 'https://www.googleapis.com/auth/calendar.readonly';

  it('forgets the cached client when a new token is stored', async () => {
    // Reconnecting can hand back a token for an entirely different Google
    // account, so a client built from the old one must not survive it.
    await storeRefreshToken({
      userId: 'u1',
      refreshToken: 'new-token',
      scope: SCOPE,
      accountEmail: 'new@example.com',
    });

    expect(cache.forgetClient).toHaveBeenCalledWith('u1');
    expect(repo.update).toHaveBeenCalled();
  });

  it('leaves the connection alone when no new token comes back', async () => {
    // An empty refresh token means "still connected, nothing new" -- the
    // cached client still matches the stored one, so it is kept.
    await storeRefreshToken({
      userId: 'u1',
      refreshToken: null,
      scope: SCOPE,
      accountEmail: 'old@example.com',
    });

    expect(cache.forgetClient).not.toHaveBeenCalled();
  });

  it('ignores a scope that does not cover the calendar', async () => {
    await storeRefreshToken({
      userId: 'u1',
      refreshToken: 'new-token',
      scope: 'openid email',
      accountEmail: 'old@example.com',
    });

    expect(repo.update).not.toHaveBeenCalled();
    expect(cache.forgetClient).not.toHaveBeenCalled();
  });
});

/**
 * The lab's own account, whose one stored connection reaches the pictures on
 * its Drive and may reach its calendar as well.
 */
describe('the account that holds the pictures', () => {
  const grant = (...scopes: string[]) => [...IDENTITY_SCOPES, ...scopes].join(' ');
  const DRIVE_ONLY = grant(...DRIVE_SCOPES);
  const BOTH = grant(...DRIVE_SCOPES, ...CALENDAR_SCOPES);
  const lab = (over: object = {}) => ({
    ...ROW,
    user_id: 'lab',
    account_email: 'lab@example.com',
    scope: DRIVE_ONLY,
    calendar_ids: ['other'],
    ...over,
  });
  const connect = (scope: string) =>
    storeRefreshToken({
      userId: 'lab',
      refreshToken: 'new-token',
      scope,
      accountEmail: 'lab@example.com',
    });

  it('asks Google to carry over what was already granted', () => {
    expect(calendarAuthParams().include_granted_scopes).toBe('true');
  });

  it('does not count a Drive connection as a calendar', async () => {
    repo.find.mockResolvedValue([lab(), { ...ROW, scope: grant(...CALENDAR_SCOPES) }]);

    expect(await getStoredToken('lab')).toBeNull();
    expect([...(await getConnectedUserIds())]).toEqual(['u1']);
    // and the pictures still find it
    expect((await tokenForGoogleAccount('lab@example.com'))?.refreshToken).toBe('old-token');
  });

  it('serves both from one connection once both are granted', async () => {
    repo.find.mockResolvedValue([lab({ scope: BOTH })]);

    expect((await getStoredToken('lab'))?.refreshToken).toBe('old-token');
    expect((await tokenForGoogleAccount('lab@example.com'))?.refreshToken).toBe('old-token');
  });

  it('takes a new token that covers the calendar and Drive', async () => {
    repo.find.mockResolvedValue([lab()]);

    await connect(BOTH);

    expect(repo.update).toHaveBeenCalledWith(
      'google_tokens',
      'tok1',
      expect.objectContaining({ refresh_token: 'enc:new-token', scope: BOTH }),
      3,
      'lab'
    );
  });

  it('keeps the Drive connection when the new token leaves Drive out', async () => {
    repo.find.mockResolvedValue([lab()]);

    await expect(connect(grant(...CALENDAR_SCOPES))).rejects.toThrow(/Drive/);

    expect(repo.update).not.toHaveBeenCalled();
    expect(cache.forgetClient).not.toHaveBeenCalled();
  });

  it('lets a Drive connection that has stopped working be replaced', async () => {
    repo.find.mockResolvedValue([lab({ last_error: 'invalid_grant' })]);

    await connect(grant(...CALENDAR_SCOPES));

    expect(repo.update).toHaveBeenCalled();
  });

  it('keeps the pictures when the calendar is disconnected', async () => {
    repo.find.mockResolvedValue([lab({ scope: BOTH })]);

    await disconnect('lab');

    expect(repo.remove).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledWith(
      'google_tokens',
      'tok1',
      { scope: DRIVE_ONLY, calendar_ids: [] },
      3,
      'lab'
    );
    expect(cache.forgetClient).toHaveBeenCalledWith('lab');
  });
});
