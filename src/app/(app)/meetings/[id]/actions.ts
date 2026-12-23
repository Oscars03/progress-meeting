'use server';

import { revalidatePath } from 'next/cache';
import { SheetRepo } from '@/lib/db/sheet-repo';
import { requireRole, requireSession, type SessionUser } from '@/lib/auth-guard';
import { canAssignWork } from '@/lib/task-rights';
import { toResult, type ActionResult } from '@/lib/action-result';
import { UserError } from '@/lib/user-error';
import { actsAsWeekLead } from '@/lib/rotation';
import { weekKey } from '@/lib/week';
import { labInstant } from '@/lib/lab-time';
import type {
  ActionItemRecord,
  MeetingAttendeeRecord,
  MeetingRecord,
  MinutesRecord,
  WeekLeadRecord,
  CellValue,
} from '@/lib/db/schema';

const ACTION_ITEM_STATUSES = ['open', 'done', 'dropped'] as const;
export type ActionItemStatus = (typeof ACTION_ITEM_STATUSES)[number];

function assertItemStatus(value: string): asserts value is ActionItemStatus {
  if (!(ACTION_ITEM_STATUSES as readonly string[]).includes(value)) {
    throw new UserError('error.invalidValue', { value });
  }
}

function requireMeetingId(meetingId: string) {
  if (!meetingId) throw new UserError('error.notFound');
}

function revalidate(meetingId: string) {
  revalidatePath(`/meetings/${meetingId}`);
  revalidatePath('/meetings');
}

/**
 * Whoever runs the week the meeting falls in, or an admin.
 *
 * This is the rule for everything that shapes a meeting rather than merely
 * takes part in it: writing the minutes, setting the running order, and
 * removing an action item somebody was given.
 *
 * Writing the minutes is writing the lab's record of what was decided, and it
 * is one row per meeting -- a save replaces what is there. Any signed-in
 * member could do it, so anyone could overwrite the agreed account of a
 * meeting they did not run. Preparing the meeting and recording it are the
 * same job, and it belongs to the week's lead.
 *
 * The other two were professor-and-above. That gave an advisor the ordering
 * of a meeting they do not run, while the student who does run it could not
 * touch it -- the same inversion this file already fixed once for the
 * minutes.
 *
 * Everybody still reads all three. Only writing is narrowed.
 */
async function runsTheMeeting(
  actor: { id: string; role: string; previewingLead?: boolean },
  meetingId: string
): Promise<boolean> {
  if (actor.role === 'admin') return true;

  const meeting = await SheetRepo.findOne<MeetingRecord>('meetings', meetingId);
  if (!meeting) throw new UserError('error.notFound');

  const start = labInstant(meeting.start_at);
  const leads = await SheetRepo.find<WeekLeadRecord>('week_leads');
  return start ? actsAsWeekLead(actor, leads, weekKey(start)) : false;
}

async function assertRunsTheMeeting(
  actor: { id: string; role: string; previewingLead?: boolean },
  meetingId: string
): Promise<void> {
  if (!(await runsTheMeeting(actor, meetingId))) throw new UserError('avail.leadOnly');
}

/**
 * Who may put an action item on somebody else's list: the same people who may
 * give work on the Tasks page -- the advisors and admin -- and whoever runs
 * this meeting, because handing out what was agreed is part of running it.
 *
 * Anybody may write down one for themselves. Until this, any member could
 * fill anybody's list, which is the one thing the Tasks page had already
 * stopped.
 */
async function mayAssignOthers(actor: SessionUser, meetingId: string): Promise<boolean> {
  return canAssignWork(actor) || (await runsTheMeeting(actor, meetingId));
}

/**
 * Minutes are one row per meeting: saving twice updates in place rather than
 * stacking revisions, so there is a single agreed record per meeting instead
 * of a pile the room has to reconcile later.
 */
export async function saveMinutesAction(
  meetingId: string,
  content: string,
  existingId: string | null,
  rowVersion: number | null
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();
    requireMeetingId(meetingId);
    await assertRunsTheMeeting(actor, meetingId);

    if (existingId && rowVersion !== null) {
      await SheetRepo.update<MinutesRecord>(
        'minutes',
        existingId,
        { content, recorded_by: actor.id },
        rowVersion,
        actor.id
      );
    } else {
      // One agreed record per meeting. Two people may open the blank minutes at
      // once, and the second to save is told so and shown the first's text:
      // writing onto it replaced what somebody had just been told was saved.
      const id = crypto.randomUUID();
      const saved = await SheetRepo.insert(
        'minutes',
        { id, meeting_id: meetingId, content, recorded_by: actor.id },
        actor.id,
        { uniqueBy: { meeting_id: meetingId } }
      );
      if (saved.id !== id && saved.content !== content) throw new UserError('error.conflict');
    }

    revalidate(meetingId);
  });
}

export async function addActionItemAction(input: {
  meetingId: string;
  title: string;
  ownerId: string;
  dueDate: string;
  sourceTaskId: string;
}): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireRole('student');

    const title = input.title.trim();
    if (!title) throw new UserError('items.titleRequired');
    requireMeetingId(input.meetingId);

    // Nobody named is the same as naming yourself for somebody who may only
    // ever name themselves; for anybody else it stays "not yet decided".
    const others = await mayAssignOthers(actor, input.meetingId);
    const ownerId = others ? input.ownerId : input.ownerId || actor.id;
    if (ownerId !== actor.id && !others) throw new UserError('items.ownOnly');

    await SheetRepo.insert(
      'action_items',
      {
        meeting_id: input.meetingId,
        title,
        owner_id: ownerId,
        due_date: input.dueDate,
        status: 'open',
        source_task_id: input.sourceTaskId,
      },
      actor.id
    );

    revalidate(input.meetingId);
  });
}

export async function setActionItemStatusAction(
  meetingId: string,
  itemId: string,
  status: string,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireRole('student');
    assertItemStatus(status);

    // Ticking an item off is its owner's, as with work on the Tasks page --
    // or whoever may hand items out in the first place. The meeting is the
    // item's own, not whichever the caller named.
    const item = await SheetRepo.findOne<ActionItemRecord>('action_items', itemId);
    if (!item) throw new UserError('error.notFound');
    if (item.owner_id !== actor.id && !(await mayAssignOthers(actor, item.meeting_id))) {
      throw new UserError('items.ownOnly');
    }

    await SheetRepo.update<ActionItemRecord>(
      'action_items',
      itemId,
      { status },
      rowVersion,
      actor.id
    );

    revalidate(meetingId);
  });
}

export async function deleteActionItemAction(
  meetingId: string,
  itemId: string,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    // Removing someone else's assigned work belongs to whoever runs the
    // meeting it came out of, not to any member who can see it.
    const actor = await requireSession();
    await assertRunsTheMeeting(actor, meetingId);
    await SheetRepo.delete('action_items', itemId, rowVersion, actor.id);
    revalidate(meetingId);
  });
}

/**
 * Replace the agenda with the given order of users.
 *
 * The whole list is rewritten rather than diffed: the order is only meaningful
 * as a sequence, and a partial update leaves two people holding the same slot.
 */
export async function setAgendaAction(meetingId: string, userIds: string[]): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();
    requireMeetingId(meetingId);
    await assertRunsTheMeeting(actor, meetingId);

    const all = await SheetRepo.find<MeetingAttendeeRecord>('meeting_attendees');
    const mine = all.filter((a) => a.meeting_id === meetingId);

    const seen = new Set<string>();
    const ordered = userIds.filter((id) => id && !seen.has(id) && seen.add(id));

    // Collect batch updates and new inserts
    const updates: { id: string; fields: Partial<Record<string, CellValue>>; expectedVersion: number }[] = [];

    for (const [index, userId] of ordered.entries()) {
      const existing = mine.find((a) => a.user_id === userId);
      const present_order = index + 1;

      if (existing) {
        if (Number(existing.present_order) === present_order) continue;
        updates.push({ id: existing.id, fields: { present_order }, expectedVersion: existing.row_version });
      } else {
        await SheetRepo.insert(
          'meeting_attendees',
          { meeting_id: meetingId, user_id: userId, attend_status: 'invited', present_order },
          actor.id
        );
      }
    }

    // Anyone dropped from the list loses their slot but keeps their row
    for (const row of mine) {
      if (!ordered.includes(row.user_id) && row.present_order !== '') {
        updates.push({ id: row.id, fields: { present_order: '' }, expectedVersion: row.row_version });
      }
    }

    if (updates.length > 0) {
      await SheetRepo.updateMany('meeting_attendees', updates, actor.id);
    }

    revalidate(meetingId);
  });
}

export async function setAttendStatusAction(
  meetingId: string,
  attendeeId: string,
  attendStatus: string,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();
    const allowed = ['invited', 'present', 'absent', 'excused'];
    if (!allowed.includes(attendStatus)) {
      throw new UserError('error.invalidValue', { value: attendStatus });
    }

    await SheetRepo.update<MeetingAttendeeRecord>(
      'meeting_attendees',
      attendeeId,
      { attend_status: attendStatus },
      rowVersion,
      actor.id
    );

    revalidate(meetingId);
  });
}
