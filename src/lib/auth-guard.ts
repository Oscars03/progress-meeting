import { getServerSession } from 'next-auth';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { authOptions } from './auth';
import { UserError } from './user-error';
import { ROLE_PREVIEW_COOKIE, effectiveRole, previewsLead } from './role-preview';
import { can, parseOverrides, type Overrides } from './permissions';
import { SheetRepo } from './db/sheet-repo';
import type { UserRecord } from './db/schema';
import type { TranslationKey, TranslationVars } from './ui/i18n';
import { RETURN_TO_HEADER, loginHref } from './return-path';

export type Role = 'admin' | 'professor' | 'student';

/**
 * Highest privilege first. A role satisfies any requirement at or below its rank.
 *
 * Three roles, because there are three kinds of people here: the person who
 * runs the system, the advisors, and the students who report to them. An
 * unrecognised role in the sheet falls to `student`, the floor -- see
 * requireSession.
 */
const RANK: Record<Role, number> = {
  admin: 3,
  professor: 2,
  student: 1,
};

export type SessionUser = {
  id: string;
  name?: string | null;
  email?: string | null;
  /**
   * What the app should behave as. Normally the stored role; for an admin who
   * is previewing another one, that one -- see lib/role-preview.ts.
   */
  role: Role;
  /**
   * What they actually are. Everything that decides whether the preview itself
   * may be changed reads this, so an admin looking through a student's eyes can
   * always put them down again.
   */
  realRole: Role;
  /**
   * Abilities an admin granted or took away for this person specifically.
   * Empty for almost everybody, which means the role decides -- see
   * lib/permissions.ts.
   */
  abilities: Overrides;
  /** Set only while `role` differs from `realRole`. */
  previewing: boolean;
  /**
   * Set while an admin is looking through the week lead's eyes. Leading a week
   * is a duty rather than a rank, so it cannot be carried by `role`.
   */
  previewingLead: boolean;
};

export class AuthorizationError extends UserError {
  constructor(key: TranslationKey = 'error.forbidden', vars?: TranslationVars) {
    super(key, vars);
    this.name = 'AuthorizationError';
  }
}

function isRole(value: unknown): value is Role {
  return typeof value === 'string' && value in RANK;
}

/**
 * The role an admin has asked to look through, if any.
 *
 * `cookies()` throws where there is no request to read one from, and this is
 * called from every action and route handler -- so a context without one must
 * mean "not previewing" rather than bringing the whole call down. Nothing is
 * granted by the answer, so failing to read it can only ever be safe.
 */
async function previewCookie(): Promise<string | undefined> {
  try {
    return (await cookies()).get(ROLE_PREVIEW_COOKIE)?.value;
  } catch {
    return undefined;
  }
}

/**
 * The caller's row as it is now: null when there is none, undefined when it
 * could not be read.
 *
 * One read per call, which the repository serves from its cache for a minute
 * -- the same read every page already makes. The two answers are kept apart
 * because they mean opposite things: no row is somebody who was removed, and a
 * failed read is a database that is busy, which must not sign everybody out.
 */
async function currentRow(userId: string): Promise<UserRecord | null | undefined> {
  try {
    return await SheetRepo.findOne<UserRecord>('users', userId);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the caller, or throw. Every server action and route handler starts here.
 *
 * The session says who they are; their row says whether they may still come in
 * and as what. The token alone used to answer both. It lasts two days and is
 * renewed for as long as a tab stays open, so somebody deactivated, demoted or
 * deleted kept everything they had -- a removed admin could even have made
 * themselves one again.
 */
export async function requireSession(): Promise<SessionUser> {
  const session = await getServerSession(authOptions);
  const user = session?.user;

  if (!user?.id) {
    throw new AuthorizationError('error.signInRequired');
  }

  const row = await currentRow(user.id);
  if (row === null || (row && row.active !== true)) {
    throw new AuthorizationError('error.signInRequired');
  }

  // An unrecognised role is treated as the least privileged, never as a pass.
  const storedRole = row ? row.role : user.role;
  const realRole: Role = isRole(storedRole) ? storedRole : 'student';

  // Honoured for admins only, and never able to select admin, so it can lower
  // what somebody sees and never raise it. For everybody else the cookie is
  // not even read.
  const preview = await previewCookie();
  const role = effectiveRole(realRole, preview);
  const previewingLead = previewsLead(realRole, preview);

  // An admin looking through another role's eyes sees that role's defaults,
  // not their own grants -- otherwise the preview would quietly keep powers
  // the person being previewed does not have.
  // A row that could not be read means no override, so a sheet hiccup narrows
  // what somebody may do rather than widening it.
  const abilities = role === realRole ? parseOverrides(row?.permissions) : {};

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role,
    realRole,
    abilities,
    // The lead view lowers the role to student as well, but a preview that
    // happened to leave the role alone would still be a preview.
    previewing: role !== realRole || previewingLead,
    previewingLead,
  };
}

/**
 * requireSession for a page: somebody who is not signed in is sent to the
 * login form instead of being thrown at.
 *
 * Next renders a layout and its page at the same time, so the (app) layout's
 * own redirect does not stop the page from running. A page that threw here
 * got the visitor to /login all the same -- but only after Next had logged the
 * throw as an error, on every signed-out visit: an old bookmark, a shared
 * link, a session past its two days. `redirect` throws too, but a kind Next
 * expects and does not log.
 *
 * Actions and route handlers keep requireSession: for them "not signed in" is
 * an answer to return (`{ ok: false }`, a 401), not somewhere to go.
 */
export async function requirePageSession(): Promise<SessionUser> {
  try {
    return await requireSession();
  } catch (error) {
    if (error instanceof AuthorizationError && error.key === 'error.signInRequired') {
      redirect(await loginPath());
    }
    throw error;
  }
}

/**
 * `/login`, carrying the page that was asked for so signing in returns to it.
 *
 * The path comes from a header the proxy sets (see lib/return-path.ts). Where
 * there is none -- outside a request, or a request the proxy did not see --
 * it is plain /login, which is what every sign-in redirect used to be.
 */
export async function loginPath(): Promise<string> {
  try {
    return loginHref((await headers()).get(RETURN_TO_HEADER));
  } catch {
    return '/login';
  }
}

/**
 * Resolve the caller and assert they are *really* an admin, ignoring any
 * preview.
 *
 * Only for the controls that govern the preview itself. Everything else must
 * go through requireRole, or previewing as a student would not actually stop
 * an admin doing admin things and the preview would be a lie.
 */
export async function requireRealAdmin(): Promise<SessionUser> {
  const user = await requireSession();

  if (user.realRole !== 'admin') {
    throw new AuthorizationError('error.roleRequired', { role: 'admin', current: user.realRole });
  }

  return user;
}

/**
 * Resolve the caller and assert they hold at least `minimum`.
 *
 * Server Actions are reachable by anyone holding the action id, so this must be
 * called inside the action itself -- being defined next to a guarded action, or
 * rendered behind a guarded page, protects nothing.
 */
export async function requireRole(minimum: Role): Promise<SessionUser> {
  const user = await requireSession();

  if (RANK[user.role] < RANK[minimum]) {
    throw new AuthorizationError('error.roleRequired', { role: minimum, current: user.role });
  }

  return user;
}

/**
 * Whether this caller may direct somebody else's work: adding a task, editing
 * one and recording progress against it.
 *
 * This is all an advisor does in the app now. It used to be one predicate,
 * `hasManagerRights`, covering everything a professor could reach: arranging
 * the agenda, confirming the week's lead, deleting other people's rows. That
 * bundled two unrelated ideas -- who assigns the work, and who runs the week
 * -- and running the week belongs to the lead.
 *
 * Takes the caller rather than the role, because an admin can now grant or
 * withdraw it one person at a time -- see lib/permissions.ts.
 */
export function directsWork(actor: Pick<SessionUser, 'role' | 'abilities'>): boolean {
  return can(actor, 'assignWork') || can(actor, 'editAnyWork');
}

/**
 * Whether this caller brings topics of their own to the meeting.
 *
 * An advisor reads the agenda; what is on it is the work of the people who
 * did it. They take no turn -- the same reason they are not polled about a
 * slot. Admin keeps it, being the account that fixes what nobody else can.
 */
export function canAddTopic(actor: Pick<SessionUser, 'role' | 'abilities'>): boolean {
  return can(actor, 'addTopic');
}

/**
 * Whether this caller may reword or drop a topic somebody else wrote.
 *
 * This used to be manager rights, which let an advisor delete a student's
 * topic outright. The topics belong to whoever wrote them.
 */
export function canEditAnyTopic(actor: Pick<SessionUser, 'role' | 'abilities'>): boolean {
  return can(actor, 'editAnyTopic');
}

// Takes the role rather than the whole caller: what somebody may mint depends
// on their rank and on nothing else about them.
export function canAssignRole(actor: Pick<SessionUser, 'role'>, target: Role): boolean {
  // Nobody may create an account more privileged than themselves.
  return RANK[actor.role] >= RANK[target];
}
