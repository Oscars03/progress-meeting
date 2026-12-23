import { SheetRepo } from '@/lib/db/sheet-repo';
import { decryptSecret, encryptSecret } from '@/lib/secret-box';
import type { GoogleTokenRecord } from '@/lib/db/schema';
import { grantsCalendar, grantsDrive, withoutCalendar } from './scopes';
import { forgetClient } from './client-cache';
import { UserError } from '@/lib/user-error';

export { CALENDAR_SCOPES } from './scopes';

export type StoredToken = {
  id: string;
  userId: string;
  refreshToken: string;
  accountEmail: string;
  connectedAt: string;
  rowVersion: number;
  /**
   * Why this connection last failed, or empty while it is healthy.
   *
   * recordTokenError has always written this -- its comment says "so the UI can
   * say so" -- but nothing read it, so a revoked grant showed as plain "not
   * connected", which reads as "never set up" rather than "this broke".
   */
  lastError: string;
};

/** True when both halves of the OAuth client are configured. */
export function googleOAuthConfigured(): boolean {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

/**
 * Save or replace a person's refresh token.
 *
 * Google only returns a refresh token on the first consent unless the flow asks
 * for it again, so an empty value here means "still connected, nothing new" and
 * must not wipe the stored one.
 */
export async function storeRefreshToken(input: {
  userId: string;
  refreshToken: string | null | undefined;
  scope: string;
  accountEmail: string;
}): Promise<void> {
  // A plain sign-in now asks for identity only, so it says nothing about the
  // calendar connection -- and must not speak for it. Without this guard a
  // sign-in would rewrite the stored scope to one with no calendar in it, and
  // a sign-in that happened to return a token would overwrite a working
  // connection with one that cannot read a calendar.
  //
  // Drive counts too: the press that connects the lab's Drive returns a token
  // worth keeping even though there is no calendar in it, and without this it
  // was silently dropped on the floor.
  if (!grantsCalendar(input.scope) && !grantsDrive(input.scope)) return;

  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const existing = rows.find((r) => r.user_id === input.userId);
  const now = new Date().toISOString();

  // One row holds one token, and the lab account's reaches every picture the
  // app has stored. A new grant that leaves Drive out must not take its place:
  // the pictures would stop opening for everybody, with nothing on screen to
  // connect that to somebody having linked a calendar. The Connect button asks
  // Google to carry Drive over, so this is for when Google did not. Once the
  // stored one has stopped working there is nothing left to protect.
  if (
    existing &&
    grantsDrive(existing.scope ?? '') &&
    !grantsDrive(input.scope) &&
    !existing.last_error
  ) {
    throw new Error('The new Google grant leaves out Drive, so the stored connection was kept');
  }

  if (!input.refreshToken) {
    if (existing) {
      await SheetRepo.update<GoogleTokenRecord>(
        'google_tokens',
        existing.id,
        { scope: input.scope, account_email: input.accountEmail, last_error: '' },
        existing.row_version,
        input.userId
      );
    }
    return;
  }

  const fields = {
    refresh_token: encryptSecret(input.refreshToken),
    scope: input.scope,
    account_email: input.accountEmail,
    connected_at: now,
    last_error: '',
  };

  // A new refresh token replaces whatever a cached client is holding, and may
  // belong to a different Google account than the one connected before. Drop
  // the client so the next call is made with the token just stored.
  forgetClient(input.userId);

  if (existing) {
    await SheetRepo.update<GoogleTokenRecord>(
      'google_tokens',
      existing.id,
      fields,
      existing.row_version,
      input.userId
    );
  } else {
    await SheetRepo.insert('google_tokens', { user_id: input.userId, ...fields }, input.userId);
  }
}

/**
 * The stored token for one person's calendar, or null when there is none.
 *
 * A connection made for the lab's Drive alone is not a calendar. It used to
 * count as one, so the lab account was told its calendar was connected, was
 * never offered the button to connect it, and every read of it failed.
 */
export async function getStoredToken(userId: string): Promise<StoredToken | null> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const row = rows.find((r) => r.user_id === userId);
  return row && grantsCalendar(row.scope ?? '') ? readable(row) : null;
}

/**
 * A row with its token decrypted, or null when it cannot be. An undecryptable
 * row is treated as "not connected" rather than an error: the fix is for the
 * person to reconnect, not for the page to fail.
 */
function readable(row: GoogleTokenRecord): StoredToken | null {
  const refreshToken = decryptSecret(row.refresh_token);
  if (!refreshToken) return null;

  return {
    id: row.id,
    userId: row.user_id,
    refreshToken,
    accountEmail: row.account_email ?? '',
    connectedAt: row.connected_at ?? '',
    rowVersion: row.row_version,
    lastError: row.last_error ?? '',
  };
}

/**
 * The stored token belonging to a particular *Google* account, whoever in the
 * app connected it.
 *
 * Files are stored on one nominated account -- the lab's -- and which app user
 * happened to press the button is not the point. `account_email` records which
 * Google account a token is for, so that is what this matches on.
 */
export async function tokenForGoogleAccount(email: string): Promise<StoredToken | null> {
  const wanted = email.trim().toLowerCase();
  if (!wanted) return null;

  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const row = rows.find(
    (r) => (r.account_email ?? '').trim().toLowerCase() === wanted && grantsDrive(r.scope ?? '')
  );
  return row ? readable(row) : null;
}

/** Everyone with a usable calendar connection, for free/busy across the group. */
export async function getConnectedUserIds(): Promise<Set<string>> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  return new Set(
    rows
      .filter((r) => grantsCalendar(r.scope ?? '') && decryptSecret(r.refresh_token) !== null)
      .map((r) => r.user_id)
  );
}

/**
 * Which of a person's Google calendars count as busy: always their main one,
 * plus whatever else they ticked in Settings.
 *
 * Google keeps lessons, TA duties and the like on separate calendars, and the
 * app used to read only the main one -- so a duty put on "TA" showed the
 * person free. Which of theirs count is the person's call, not the app's: a
 * calendar can just as well hold things that do not take their time.
 */
export async function countedCalendarIds(userId: string): Promise<string[]> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const chosen = rows.find((r) => r.user_id === userId)?.calendar_ids;
  const extra = Array.isArray(chosen) ? chosen.filter((id): id is string => typeof id === 'string' && id !== '') : [];
  return [...new Set(['primary', ...extra])];
}

/** Store which calendars, besides the main one, count as busy for this person. */
export async function saveCountedCalendarIds(userId: string, ids: string[]): Promise<void> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens', { fresh: true });
  const row = rows.find((r) => r.user_id === userId);
  if (!row) throw new UserError('calendar.notConnected');
  await SheetRepo.update<GoogleTokenRecord>(
    'google_tokens',
    row.id,
    { calendar_ids: [...new Set(ids.filter((id) => id && id !== 'primary'))] },
    row.row_version,
    userId
  );
}

/** Record why a connection stopped working, so the UI can say so. */
export async function recordTokenError(userId: string, message: string): Promise<void> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const row = rows.find((r) => r.user_id === userId);
  if (!row) return;
  await SheetRepo.update<GoogleTokenRecord>(
    'google_tokens',
    row.id,
    { last_error: message.slice(0, 300) },
    row.row_version,
    userId
  );
}

/**
 * Stop using somebody's calendar.
 *
 * On the lab account the same row is what reaches the pictures on its Drive,
 * so there only the calendar is taken out of it and the rest is kept.
 */
export async function disconnect(userId: string): Promise<void> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  const row = rows.find((r) => r.user_id === userId);
  if (!row) return;
  if (grantsDrive(row.scope ?? '')) {
    await SheetRepo.update<GoogleTokenRecord>(
      'google_tokens',
      row.id,
      { scope: withoutCalendar(row.scope ?? ''), calendar_ids: [] },
      row.row_version,
      userId
    );
  } else {
    await SheetRepo.delete('google_tokens', row.id, row.row_version, userId);
  }
  // Changing the row is not enough on its own: a client built from this token
  // is cached in memory, and would go on reading the calendar of somebody who
  // has just disconnected until it aged out.
  forgetClient(userId);
}

/**
 * Connections that have stopped working, for an admin to chase.
 *
 * A grant can be revoked from the Google account side at any time -- somebody
 * removes the app from their third-party access, or changes their password --
 * and the app finds out only when a free/busy read fails. That failure is
 * swallowed on purpose so one broken calendar does not fail the whole grid,
 * which means nothing surfaces it unless somebody asks. This is the asking.
 */
export async function brokenConnections(): Promise<
  { userId: string; accountEmail: string; lastError: string }[]
> {
  const rows = await SheetRepo.find<GoogleTokenRecord>('google_tokens');
  return rows
    .filter((r) => (r.last_error ?? '') !== '')
    .map((r) => ({
      userId: r.user_id,
      accountEmail: r.account_email ?? '',
      lastError: r.last_error ?? '',
    }));
}
