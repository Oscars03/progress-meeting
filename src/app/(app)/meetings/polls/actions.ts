'use server';

import { revalidatePath } from 'next/cache';
import { SheetRepo } from '@/lib/db/sheet-repo';
import { requireSession } from '@/lib/auth-guard';
import { isChoice, type Choice } from '@/lib/poll-tally';
import { actsAsWeekLead } from '@/lib/rotation';
import { weekKey } from '@/lib/week';
import { labDay, labInstant } from '@/lib/lab-time';
import { UserError } from '@/lib/user-error';
import { toResult } from '@/lib/action-result';
import type {
  WeekLeadRecord,
  AvailabilityPollRecord,
  AvailabilitySlotRecord,
  AvailabilityVoteRecord,
  TermBreakRecord,
  UserRecord,
} from '@/lib/db/schema';
import { breakCovering } from '@/lib/term-breaks';
import { memberIds } from '@/lib/members';
import { getT } from '@/lib/ui/server-i18n';

function assertChoice(value: string): asserts value is Choice {
  if (!isChoice(value)) {
    throw new UserError('polls.error.invalidAnswer', { value });
  }
}

function revalidate(pollId?: string) {
  revalidatePath('/meetings/polls');
  if (pollId) revalidatePath(`/meetings/polls/${pollId}`);
  revalidatePath('/meetings');
}

/**
 * Open a poll asking everyone to confirm a time.
 *
 * Whoever holds the week is the one preparing that meeting, so arranging its
 * time is their job -- not a rank. An admin can always step in, otherwise a
 * week whose lead is not yet confirmed would have nobody able to act at all.
 *
 * Checked here rather than only in the page: a server action is reachable by
 * anyone holding its id, so a hidden button protects nothing.
 */
/**
 * Running a poll belongs to whoever runs the week it is for -- the same rule
 * that governs opening one. Admin stays the fallback, so a week with no
 * confirmed lead is not a poll nobody can finish.
 *
 * The week comes from the poll's own slots, so a poll is governed by the week
 * it would schedule, not by when it happened to be created.
 */
async function assertRunsThePoll(
  actor: { id: string; role: string },
  pollSlots: { start_at: string }[],
): Promise<void> {
  if (actor.role === 'admin') return;

  const earliest = [...pollSlots].sort((a, b) => a.start_at.localeCompare(b.start_at))[0];
  if (!earliest) throw new UserError('avail.leadOnly');

  const leads = await SheetRepo.find<WeekLeadRecord>('week_leads');
  if (!actsAsWeekLead(actor, leads, weekKey(labInstant(earliest.start_at) ?? new Date(NaN)))) {
    throw new UserError('avail.leadOnly');
  }
}

export async function createPollAction(input: {
  title: string;
  note: string;
  slots: { start: string; end: string }[];
}) {
  return toResult(async () => {
  const actor = await requireSession();

  const title = input.title.trim();
  if (!title) throw new UserError('polls.error.titleRequired');

  // The slot pickers are datetime-locals, so what arrives is a bare wall clock.
  // Resolve it against the lab's zone here, once, and carry instants from this
  // point on: the winning slot is copied straight into the meeting it creates.
  // A half-filled row is the form's spare slot, not a mistake, so it is dropped;
  // a row that is filled in but unreadable is a mistake and says so.
  const filled = input.slots.filter((s) => s.start?.trim() && s.end?.trim());
  if (filled.length === 0) throw new UserError('polls.error.minSlots');

  const slots = filled.map((s) => {
    const start = labInstant(s.start);
    const end = labInstant(s.end);
    if (!start || !end || end <= start) throw new UserError('polls.error.invalidTime');
    return { start: start.toISOString(), end: end.toISOString() };
  });

  if (actor.role !== 'admin') {
    const week = weekKey(new Date(slots[0].start));
    const leads = await SheetRepo.find<WeekLeadRecord>('week_leads');
    if (!actsAsWeekLead(actor, leads, week)) throw new UserError('avail.leadOnly');
  }

  const breaks = await SheetRepo.find<TermBreakRecord>('term_breaks');
  for (const s of slots) {
    const coveringBreak = breakCovering(breaks, labDay(new Date(s.start)));
    if (coveringBreak) throw new UserError('error.duringBreak', { name: coveringBreak.name });
  }

  // Two open polls asking for the same hours split the answers between them,
  // and each one can then be confirmed into its own meeting. The page does not
  // stop this -- it may be stale, or somebody else asked a minute ago -- so it
  // is refused here, naming the poll that already asks.
  const [polls, existingSlots] = await Promise.all([
    SheetRepo.find<AvailabilityPollRecord>('availability_polls', { fresh: true }),
    SheetRepo.find<AvailabilitySlotRecord>('availability_slots', { fresh: true }),
  ]);
  const openPolls = new Map(polls.filter((p) => p.status === 'open').map((p) => [p.id, p]));
  for (const s of slots) {
    const start = Date.parse(s.start);
    const end = Date.parse(s.end);
    const same = existingSlots.find(
      (x) => openPolls.has(x.poll_id) && Date.parse(x.start_at) === start && Date.parse(x.end_at) === end
    );
    if (same) {
      const existing = openPolls.get(same.poll_id)!;
      throw new UserError('polls.error.duplicateTime', { title: existing.title, pollId: existing.id });
    }
  }

  const poll = await SheetRepo.insert(
    'availability_polls',
    {
      title,
      owner_id: actor.id,
      status: 'open',
      meeting_id: '',
      note: input.note?.trim() ?? '',
    },
    actor.id
  );

  for (const s of slots) {
    await SheetRepo.insert(
      'availability_slots',
      { poll_id: poll.id, start_at: s.start, end_at: s.end },
      actor.id
    );
  }

  revalidate(poll.id);
  return { pollId: poll.id };
  });
}

/**
 * Record one person's answer for one slot.
 *
 * One vote per person per slot: answering again replaces the old answer rather
 * than adding a second, so the tally cannot count the same person twice.
 */
export async function voteAction(
  pollId: string,
  slotId: string,
  choice: string
) {
  return toResult(async () => {
  const actor = await requireSession();
  assertChoice(choice);

  // Only the people the meeting has to suit. Admin is a system account: it
  // takes no turn, its free time is not weighed, and it is not counted when
  // deciding whether everyone has answered -- so accepting its vote would add
  // a yes to a tally whose denominator leaves that voter out, and a slot could
  // read as "everyone can make it" while a member had said nothing.
  const users = await SheetRepo.find<UserRecord>('users');
  if (!memberIds(users).has(actor.id)) throw new UserError('polls.error.notAVoter');

  const votes = await SheetRepo.find<AvailabilityVoteRecord>('availability_votes');
  const existing = votes.find((v) => v.slot_id === slotId && v.user_id === actor.id);

  if (existing) {
    if (existing.choice === choice) return;
    await SheetRepo.update<AvailabilityVoteRecord>(
      'availability_votes',
      existing.id,
      { choice },
      existing.row_version,
      actor.id
    );
  } else {
    await SheetRepo.insert(
      'availability_votes',
      { slot_id: slotId, user_id: actor.id, choice },
      actor.id,
      // A vote read a moment ago as absent can already be there -- another tab,
      // another instance. The answer being cast now is the current one, so it
      // replaces what is there rather than being dropped on the floor.
      { uniqueBy: { slot_id: slotId, user_id: actor.id }, onConflict: 'update' }
    );
  }

  revalidate(pollId);
  });
}

export async function closePollAction(
  pollId: string,
  rowVersion: number,
  status: 'open' | 'closed'
) {
  return toResult(async () => {
  const actor = await requireSession();

  const slots = await SheetRepo.find<AvailabilitySlotRecord>('availability_slots');
  await assertRunsThePoll(actor, slots.filter((s) => s.poll_id === pollId));

  await SheetRepo.update<AvailabilityPollRecord>(
    'availability_polls',
    pollId,
    { status },
    rowVersion,
    actor.id
  );
  revalidate(pollId);
  });
}

/**
 * Turn the chosen slot into a real meeting and close the poll.
 *
 * The poll keeps meeting_id so the decision stays traceable: which options were
 * offered, who answered what, and which one won.
 */
export async function confirmSlotAction(
  pollId: string,
  rowVersion: number,
  slotId: string
) {
  return toResult(async () => {
  const actor = await requireSession();

  const [polls, slots] = await Promise.all([
    SheetRepo.find<AvailabilityPollRecord>('availability_polls'),
    SheetRepo.find<AvailabilitySlotRecord>('availability_slots'),
  ]);

  const poll = polls.find((p) => p.id === pollId);
  if (!poll) throw new UserError('polls.error.notFound');
  if (poll.meeting_id) throw new UserError('polls.error.alreadyConfirmed');

  const slot = slots.find((s) => s.id === slotId && s.poll_id === pollId);
  if (!slot) throw new UserError('polls.error.slotNotFound');

  // Not everybody has to have answered. Waiting on the last few held the
  // week -- and with it the rotation -- hostage to whoever never opened the
  // poll, so whoever runs it decides when enough is known. The page names the
  // people still silent in the confirm prompt, so the choice is made knowingly.

  const breaks = await SheetRepo.find<TermBreakRecord>('term_breaks');
  const slotStart = labInstant(slot.start_at);
  const coveringBreak = slotStart ? breakCovering(breaks, labDay(slotStart)) : null;
  if (coveringBreak) throw new UserError('error.duringBreak', { name: coveringBreak.name });

  await assertRunsThePoll(actor, [slot]);

  /**
   * The meeting is named, not dated.
   *
   * It used to inherit the poll's title, which is generated as "Confirm the
   * meeting time for Sat 19 Sep 18:00-19:00" -- the time baked into the text.
   * Moving the meeting afterwards changed start_at and end_at and could not
   * change that, so the invitation in everybody's inbox and the block on the
   * calendar both went on announcing an hour the meeting was no longer at.
   *
   * A meeting already carries its time in two columns. The name does not have
   * to say it again, and cannot be kept honest if it does.
   */
  const t = await getT();

  // The poll is claimed before the meeting exists, under the id the meeting is
  // about to be given. The other way round, a page with an old version of the
  // poll created the meeting, was refused on the poll, and created another one
  // with every further press.
  const meetingId = crypto.randomUUID();
  const claimed = await SheetRepo.update<AvailabilityPollRecord>(
    'availability_polls',
    pollId,
    { status: 'closed', meeting_id: meetingId },
    rowVersion,
    actor.id
  );

  try {
    await SheetRepo.insert(
      'meetings',
      {
        id: meetingId,
        title: t('avail.meetingTitle'),
        start_at: slot.start_at,
        end_at: slot.end_at,
        location: '',
        meet_link: '',
        status: 'scheduled',
        recurrence_rule: '',
        owner_id: poll.owner_id || actor.id,
        notes: poll.note ?? '',
      },
      actor.id
    );
  } catch (err) {
    // No meeting after all, so the poll goes back to being answerable instead
    // of pointing at one that does not exist.
    await SheetRepo.update<AvailabilityPollRecord>(
      'availability_polls',
      pollId,
      { status: poll.status, meeting_id: '' },
      claimed.row_version,
      actor.id
    );
    throw err;
  }

  revalidate(pollId);
  return { meetingId };
  });
}

export async function deletePollAction(pollId: string, rowVersion: number) {
  return toResult(async () => {
  const actor = await requireSession();

  const [slots, votes] = await Promise.all([
    SheetRepo.find<AvailabilitySlotRecord>('availability_slots'),
    SheetRepo.find<AvailabilityVoteRecord>('availability_votes'),
  ]);

  const mySlots = slots.filter((s) => s.poll_id === pollId);
  await assertRunsThePoll(actor, mySlots);
  const slotIds = new Set(mySlots.map((s) => s.id));

  // The poll first: it is the write that checks the version. Last, a page left
  // open lost every vote and slot before being told it was out of date, and the
  // empty poll that remained could not be deleted by its lead either.
  await SheetRepo.delete('availability_polls', pollId, rowVersion, actor.id);

  // Batch delete: 1 API call per tab instead of N sequential calls.
  const voteItems = votes
    .filter((v) => slotIds.has(v.slot_id))
    .map((v) => ({ id: v.id, expectedVersion: v.row_version }));
  await SheetRepo.deleteMany('availability_votes', voteItems, actor.id);

  const slotItems = mySlots.map((s) => ({ id: s.id, expectedVersion: s.row_version }));
  await SheetRepo.deleteMany('availability_slots', slotItems, actor.id);

  revalidate();
  });
}
