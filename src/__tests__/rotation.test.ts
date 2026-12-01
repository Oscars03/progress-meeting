import { describe, it, expect } from 'vitest';
import {
  activeWeekKey,
  agendaWeekKey,
  actsAsWeekLead,
  rotationMembers,
  suggestNextHost,
  leadForWeek,
  meetingsInWeek,
  nextMeeting,
  planWeekLeads,
  plannedWeeksBefore,
  weeksRunBy,
  leadsCurrentOrLater,
  slippedIn,
} from '../lib/rotation';
import { weekKey } from '../lib/week';
import type { MeetingRecord, TermBreakRecord, UserRecord, WeekLeadRecord } from '../lib/db/schema';

function user(
  id: string,
  role: string,
  joined: string,
  active = true,
  rotationOrder: number | string = '',
): UserRecord {
  return {
    id,
    created_at: joined,
    updated_at: joined,
    row_version: 1,
    created_by: 'seed',
    name: id,
    email: `${id}@test.com`,
    password_hash: '',
    role,
    team_id: '',
    line_id: '',
    active,
    rotation_order: rotationOrder,
    permissions: '',
  };
}

function meeting(id: string, start: string, host = '', status = 'scheduled', owner = ''): MeetingRecord {
  return {
    id,
    created_at: start,
    updated_at: start,
    row_version: 1,
    created_by: 'seed',
    title: id,
    start_at: start,
    end_at: start,
    location: '',
    meet_link: '',
    status,
    recurrence_rule: '',
    owner_id: owner,
    notes: '',
    google_event_id: '',
    google_calendar_owner_id: '',
    google_synced_at: '',
    host_id: host,
  };
}

function lead(week: string, userId: string): WeekLeadRecord {
  return {
    id: `${week}-${userId}`,
    created_at: week,
    updated_at: week,
    row_version: 1,
    created_by: 'seed',
    week_key: week,
    user_id: userId,
  };
}

const students = [
  user('stu1', 'member', '2026-01-01'),
  user('stu2', 'member', '2026-01-02'),
  user('stu3', 'member', '2026-01-03'),
];

describe('rotationMembers', () => {
  it('excludes professors, admins and viewers', () => {
    const users = [
      ...students,
      user('prof', 'professor', '2026-01-01'),
      user('root', 'admin', '2026-01-01'),
      user('guest', 'viewer', '2026-01-01'),
    ];

    expect(rotationMembers(users).map((u) => u.id)).toEqual(['stu1', 'stu2', 'stu3']);
  });

  it('excludes deactivated students', () => {
    const users = [...students, user('gone', 'member', '2026-01-04', false)];
    expect(rotationMembers(users).map((u) => u.id)).not.toContain('gone');
  });

  it('keeps a student lead who holds manager rank', () => {
    const users = [...students, user('lead', 'manager', '2026-01-04')];
    expect(rotationMembers(users).map((u) => u.id)).toContain('lead');
  });
});

describe('suggestNextHost', () => {
  it('starts at the top of the list when nobody has held a week', () => {
    expect(suggestNextHost(students, [])?.id).toBe('stu1');
  });

  it('steps to the student after whoever held the most recent week', () => {
    expect(suggestNextHost(students, [lead('2026-W10', 'stu1')])?.id).toBe('stu2');
  });

  it('wraps around at the end of the list', () => {
    expect(suggestNextHost(students, [lead('2026-W10', 'stu3')])?.id).toBe('stu1');
  });

  it('reads "most recent" by week key, not by row order', () => {
    const leads = [lead('2026-W07', 'stu3'), lead('2026-W38', 'stu1'), lead('2026-W10', 'stu2')];
    expect(suggestNextHost(students, leads)?.id).toBe('stu2');
  });

  it('follows the order an admin arranged, not the order people joined', () => {
    // Joined stu1, stu2, stu3 -- arranged stu3, stu2, stu1.
    const arranged = [
      user('stu1', 'member', '2026-01-01', true, 3),
      user('stu2', 'member', '2026-01-02', true, 2),
      user('stu3', 'member', '2026-01-03', true, 1),
    ];

    expect(rotationMembers(arranged).map((u) => u.id)).toEqual(['stu3', 'stu2', 'stu1']);
    expect(suggestNextHost(arranged, [lead('2026-W10', 'stu3')])?.id).toBe('stu2');
  });

  it('queues a student nobody placed after the ones who were', () => {
    const mixed = [
      user('placed', 'member', '2026-01-09', true, 1),
      user('newcomer', 'member', '2026-01-01'),
    ];

    expect(rotationMembers(mixed).map((u) => u.id)).toEqual(['placed', 'newcomer']);
  });

  it('starts over when the last lead has left the rotation', () => {
    expect(suggestNextHost(students, [lead('2026-W10', 'graduated')])?.id).toBe('stu1');
  });

  it('needs no meeting for a week to count as taken', () => {
    // The whole point of storing the duty on the week: no meetings exist here.
    expect(suggestNextHost(students, [lead('2026-W38', 'stu1')])?.id).toBe('stu2');
  });

  it('returns null when there are no students', () => {
    expect(suggestNextHost([user('prof', 'professor', '2026-01-01')], [])).toBeNull();
  });
});

describe('leadForWeek', () => {
  it('finds the lead for the asked-for week only', () => {
    const leads = [lead('2026-W37', 'stu1'), lead('2026-W38', 'stu2')];
    expect(leadForWeek(leads, '2026-W38')?.user_id).toBe('stu2');
    expect(leadForWeek(leads, '2026-W39')).toBeNull();
  });
});

/**
 * Who runs a week, including an admin looking through the lead's eyes.
 *
 * Every page and every action asks this rather than isWeekLead, so that the
 * preview is coherent: showing the lead's buttons and then refusing behind
 * them would be worse than not offering them.
 */
describe('actsAsWeekLead', () => {
  const thisWeek = weekKey();
  const nextWeek = '2099-W01';

  it('is true for whoever actually holds the week', () => {
    const leads = [lead(nextWeek, 'stu1')];
    expect(actsAsWeekLead({ id: 'stu1' }, leads, nextWeek)).toBe(true);
    expect(actsAsWeekLead({ id: 'stu2' }, leads, nextWeek)).toBe(false);
  });

  it('is true for somebody previewing the lead view, for this week', () => {
    expect(actsAsWeekLead({ id: 'boss', previewingLead: true }, [], thisWeek)).toBe(true);
  });

  // The preview answers "what does this week's lead see". It is not a way to
  // take over a week somebody else holds.
  it('does not reach any other week', () => {
    const leads = [lead(nextWeek, 'stu1')];
    expect(actsAsWeekLead({ id: 'boss', previewingLead: true }, leads, nextWeek)).toBe(false);
  });

  it('is false for anybody not previewing, with no week of their own', () => {
    expect(actsAsWeekLead({ id: 'boss' }, [], thisWeek)).toBe(false);
    expect(actsAsWeekLead({ id: 'boss', previewingLead: false }, [], thisWeek)).toBe(false);
  });
});

describe('weeksRunBy', () => {
  it('is the weeks they hold when not previewing', () => {
    const leads = [lead('2026-W37', 'stu1'), lead('2026-W38', 'stu2')];
    expect(weeksRunBy({ id: 'stu1' }, leads)).toEqual(['2026-W37']);
  });

  it('folds the current week in while previewing the lead view', () => {
    expect(weeksRunBy({ id: 'boss', previewingLead: true }, [])).toEqual([weekKey()]);
  });

  it('does not list the current week twice for a lead previewing their own week', () => {
    const leads = [lead(weekKey(), 'stu1')];
    expect(weeksRunBy({ id: 'stu1', previewingLead: true }, leads)).toEqual([weekKey()]);
  });
});

// Decides whether the free-time button reads "schedule" or "summary".
describe('leadsCurrentOrLater', () => {
  it('counts this week and weeks to come', () => {
    expect(leadsCurrentOrLater({ id: 'stu1' }, [lead(weekKey(), 'stu1')])).toBe(true);
    expect(leadsCurrentOrLater({ id: 'stu1' }, [lead('2099-W01', 'stu1')])).toBe(true);
  });

  // Leading a week once does not make you the one who schedules now.
  it('does not count a week already over', () => {
    expect(leadsCurrentOrLater({ id: 'stu1' }, [lead('2020-W01', 'stu1')])).toBe(false);
  });

  it('is false for somebody who leads nothing', () => {
    expect(leadsCurrentOrLater({ id: 'prof' }, [lead(weekKey(), 'stu1')])).toBe(false);
  });
});

describe('meetingsInWeek', () => {
  it('keeps only meetings inside the ISO week, earliest first', () => {
    const meetings = [
      meeting('wed', '2026-09-16T09:00:00.000Z'),
      meeting('mon', '2026-09-14T09:00:00.000Z'),
      meeting('nextWeek', '2026-09-22T09:00:00.000Z'),
      meeting('lastWeek', '2026-09-08T09:00:00.000Z'),
    ];

    const inWeek = meetingsInWeek(meetings, new Date('2026-09-15T00:00:00.000Z'));
    expect(inWeek.map((m) => m.id)).toEqual(['mon', 'wed']);
  });

  it('drops cancelled meetings', () => {
    const meetings = [meeting('off', '2026-09-16T09:00:00.000Z', '', 'cancelled')];
    expect(meetingsInWeek(meetings, new Date('2026-09-15T00:00:00.000Z'))).toEqual([]);
  });
});

describe('activeWeekKey', () => {
  // 2026-W38 is Mon 14 - Sun 20 Sep; stu1 leads it.
  const leads = [lead('2026-W38', 'stu1'), lead('2026-W02', 'stu2')];
  const byLead = (id: string, start: string, status = 'scheduled') => meeting(id, start, '', status, 'stu1');
  const nextLabDay = new Date('2026-09-17T02:00:00.000Z'); // Thu 17th, 09:00 lab time

  it('is the plain calendar week when there is no meeting', () => {
    const now = new Date('2026-09-16T10:00:00.000Z'); // Wed, 17:00 in the lab, still 2026-W38
    expect(activeWeekKey([], leads, now)).toBe(weekKey(now));
  });

  it("does not roll over on the same lab day the lead's meeting ends", () => {
    const meetings = [byLead('wed', '2026-09-16T09:00:00.000Z')]; // ends 16:00 lab time
    const sameLabDay = new Date('2026-09-16T10:00:00.000Z'); // 17:00 lab time, still the 16th
    expect(activeWeekKey(meetings, leads, sameLabDay)).toBe('2026-W38');
  });

  it("rolls onto the next week the lab day after the lead's meeting ends", () => {
    const meetings = [byLead('wed', '2026-09-16T09:00:00.000Z')];
    expect(activeWeekKey(meetings, leads, nextLabDay)).toBe('2026-W39');
  });

  it('ignores a meeting that has not happened yet', () => {
    const meetings = [meeting('future', '2026-09-23T09:00:00.000Z', '', 'scheduled', 'stu1')]; // next week
    const now = new Date('2026-09-16T10:00:00.000Z');
    expect(activeWeekKey(meetings, [...leads, lead('2026-W39', 'stu1')], now)).toBe('2026-W38');
  });

  it('ignores a cancelled meeting even once its grace day has passed', () => {
    const meetings = [byLead('off', '2026-09-16T09:00:00.000Z', 'cancelled')];
    expect(activeWeekKey(meetings, leads, nextLabDay)).toBe('2026-W38');
  });

  it('never falls behind the calendar week, however old a graced meeting is', () => {
    const meetings = [meeting('old', '2026-01-05T09:00:00.000Z', '', 'scheduled', 'stu2')]; // long-past week
    const now = new Date('2026-09-16T10:00:00.000Z');
    expect(activeWeekKey(meetings, leads, now)).toBe(weekKey(now));
  });

  it('is unaffected by the order meetings are read in', () => {
    const recent = byLead('wed', '2026-09-16T09:00:00.000Z');
    const old = meeting('old', '2026-01-05T09:00:00.000Z', '', 'scheduled', 'stu2');
    expect(activeWeekKey([old, recent], leads, nextLabDay)).toBe('2026-W39');
    expect(activeWeekKey([recent, old], leads, nextLabDay)).toBe('2026-W39');
  });

  // The 2026-12-01 case: last week's lead held their meeting on this week's
  // Monday, and this week's lead meets on Friday.
  it("does not roll on a meeting somebody else organised in the lead's week", () => {
    const slippedIn = meeting('mon', '2026-09-14T03:00:00.000Z', '', 'scheduled', 'stu3');
    expect(activeWeekKey([slippedIn], leads, new Date('2026-09-15T12:00:00.000Z'))).toBe('2026-W38');
  });

  it("rolls the lab day after the lead's own meeting, a slipped-in one notwithstanding", () => {
    const slippedIn = meeting('mon', '2026-09-14T03:00:00.000Z', '', 'scheduled', 'stu3');
    const friday = byLead('fri', '2026-09-18T03:00:00.000Z');
    expect(activeWeekKey([slippedIn, friday], leads, new Date('2026-09-15T12:00:00.000Z'))).toBe('2026-W38');
    // Saturday, the lab day after Friday's meeting: now it moves on.
    expect(activeWeekKey([slippedIn, friday], leads, new Date('2026-09-19T02:00:00.000Z'))).toBe('2026-W39');
  });

  it('stays while another meeting of the week is still to come', () => {
    const monday = byLead('mon', '2026-09-14T03:00:00.000Z');
    const friday = meeting('fri', '2026-09-18T03:00:00.000Z', '', 'scheduled', 'stu3');
    expect(activeWeekKey([monday, friday], leads, new Date('2026-09-15T12:00:00.000Z'))).toBe('2026-W38');
    expect(activeWeekKey([monday, friday], leads, new Date('2026-09-19T02:00:00.000Z'))).toBe('2026-W39');
  });

  it('waits for the calendar when the week has no confirmed lead', () => {
    const meetings = [byLead('wed', '2026-09-16T09:00:00.000Z')];
    expect(activeWeekKey(meetings, [], nextLabDay)).toBe('2026-W38');
  });
});

describe('slippedIn', () => {
  const leads = [lead('2026-W37', 'stu1'), lead('2026-W38', 'stu2')];
  const at = (owner: string, start = '2026-09-14T03:00:00.000Z') => meeting('m', start, '', 'scheduled', owner);

  it("is last week's lead's meeting held in this week", () => {
    expect(slippedIn(at('stu1'), leads)).toBe(true);
  });

  it("is not this week's lead's own meeting, nor anybody else's", () => {
    expect(slippedIn(at('stu2'), leads)).toBe(false);
    expect(slippedIn(at('root'), leads)).toBe(false);
    expect(slippedIn(at(''), leads)).toBe(false);
  });

  it('is not when one person leads both weeks', () => {
    expect(slippedIn(at('stu1'), [...leads.slice(0, 1), lead('2026-W38', 'stu1')])).toBe(false);
  });
});

// The lab's own break, 1-18 Oct 2026: Thursday of W40 to Sunday of W42.
describe('agendaWeekKey', () => {
  const breaks = [{ id: 'b', name: '1/2569', start_date: '2026-10-01', end_date: '2026-10-18' } as TermBreakRecord];

  it('is the active week when that week is a working one', () => {
    // Tue 29 Sep: the break starts on Thursday, so W40 is still a working week.
    expect(agendaWeekKey([], [], breaks, new Date('2026-09-29T03:00:00.000Z'))).toBe('2026-W40');
  });

  it('skips every break week to the first week back', () => {
    expect(agendaWeekKey([], [], breaks, new Date('2026-10-06T03:00:00.000Z'))).toBe('2026-W43');
    expect(agendaWeekKey([], [], breaks, new Date('2026-10-14T03:00:00.000Z'))).toBe('2026-W43');
  });

  it('skips the break when a meeting rolls the week into it', () => {
    // Meeting Wed 30 Sep; the next lab day rolls W40 over into the break.
    const meetings = [meeting('wed', '2026-09-30T03:00:00.000Z', '', 'scheduled', 'stu1')];
    expect(agendaWeekKey(meetings, [lead('2026-W40', 'stu1')], breaks, new Date('2026-10-01T03:00:00.000Z'))).toBe('2026-W43');
  });

  it('is the active week when there are no breaks', () => {
    expect(agendaWeekKey([], [], [], new Date('2026-10-06T03:00:00.000Z'))).toBe('2026-W41');
  });
});

describe('nextMeeting', () => {
  it('returns the soonest meeting that has not started', () => {
    const meetings = [
      meeting('later', '2026-09-20T09:00:00.000Z'),
      meeting('past', '2026-09-01T09:00:00.000Z'),
      meeting('soon', '2026-09-15T09:00:00.000Z'),
    ];

    expect(nextMeeting(meetings, new Date('2026-09-14T00:00:00.000Z'))?.id).toBe('soon');
  });

  it('returns null when everything is in the past', () => {
    const meetings = [meeting('past', '2026-09-01T09:00:00.000Z')];
    expect(nextMeeting(meetings, new Date('2026-09-14T00:00:00.000Z'))).toBeNull();
  });
});

describe('planWeekLeads', () => {
  const people = [
    user('a', 'student', '2026-01-01', true, 1),
    user('b', 'student', '2026-01-02', true, 2),
    user('c', 'student', '2026-01-03', true, 3),
    user('prof', 'professor', '2026-01-01'),
  ];
  const held = (week_key: string, user_id: string) =>
    ({ id: week_key, week_key, user_id } as WeekLeadRecord);
  const brk = (start_date: string, end_date: string) =>
    ({ id: 'x', name: 'ปิดเทอม', start_date, end_date } as TermBreakRecord);

  it('carries the arranged order forward from the latest confirmed week', () => {
    const plan = planWeekLeads(people, [held('2026-W38', 'a')], [], '2026-W38', 5);
    expect(plan.map((w) => w.user_id)).toEqual(['a', 'b', 'c', 'a', 'b']);
    expect(plan.map((w) => w.confirmed)).toEqual([true, false, false, false, false]);
    expect(plan[0].monday).toBe('2026-09-14');
  });

  it('skips a break week without using up a turn', () => {
    // 2026-W40 is 28 Sep - 4 Oct.
    const plan = planWeekLeads(
      people,
      [held('2026-W38', 'a')],
      [brk('2026-09-28', '2026-10-04')],
      '2026-W39',
      3
    );
    expect(plan.map((w) => [w.week_key, w.user_id, w.break_name])).toEqual([
      ['2026-W39', 'b', null],
      ['2026-W40', null, 'ปิดเทอม'],
      ['2026-W41', 'c', null],
    ]);
  });

  it('counts the weeks between the last lead and the start', () => {
    const plan = planWeekLeads(people, [held('2026-W38', 'a')], [], '2026-W41', 1);
    // W39 b, W40 c, W41 a
    expect(plan[0].user_id).toBe('a');
  });

  it('leaves a passed-over week empty instead of inventing a lead for it', () => {
    const plan = planWeekLeads(
      people,
      [held('2026-W36', 'a'), held('2026-W38', 'b')],
      [],
      '2026-W37',
      3
    );
    expect(plan.map((w) => w.user_id)).toEqual([null, 'b', 'c']);
  });

  it('starts at the top of the order when nobody has held a week', () => {
    const plan = planWeekLeads(people, [], [], '2026-W38', 2);
    expect(plan.map((w) => w.user_id)).toEqual(['a', 'b']);
  });
});

describe('plannedWeeksBefore', () => {
  const people = [
    user('a', 'student', '2026-01-01', true, 1),
    user('b', 'student', '2026-01-02', true, 2),
    user('c', 'student', '2026-01-03', true, 3),
  ];
  const held = (week_key: string, user_id: string) =>
    ({ id: week_key, week_key, user_id } as WeekLeadRecord);
  const brk = (start_date: string, end_date: string) =>
    ({ id: 'x', name: 'ปิดเทอม', start_date, end_date } as TermBreakRecord);

  it('fixes the weeks up to a later choice as the order lands them', () => {
    expect(plannedWeeksBefore(people, [held('2026-W38', 'a')], [], '2026-W41')).toEqual([
      { week_key: '2026-W39', user_id: 'b' },
      { week_key: '2026-W40', user_id: 'c' },
    ]);
  });

  it('leaves a break week in the gap unheld', () => {
    // 2026-W40 is 28 Sep - 4 Oct.
    const gap = plannedWeeksBefore(
      people,
      [held('2026-W38', 'a')],
      [brk('2026-09-28', '2026-10-04')],
      '2026-W42'
    );
    expect(gap).toEqual([
      { week_key: '2026-W39', user_id: 'b' },
      { week_key: '2026-W41', user_id: 'c' },
    ]);
  });

  it('has nothing to fix for the next week, or one at or before the latest', () => {
    const leads = [held('2026-W38', 'a'), held('2026-W40', 'c')];
    expect(plannedWeeksBefore(people, leads, [], '2026-W41')).toEqual([]);
    expect(plannedWeeksBefore(people, leads, [], '2026-W39')).toEqual([]);
    expect(plannedWeeksBefore(people, leads, [], '2026-W40')).toEqual([]);
  });

  it('has no order to hold to when nothing is confirmed', () => {
    expect(plannedWeeksBefore(people, [], [], '2026-W41')).toEqual([]);
  });

  it('lets the rotation carry on from the chosen student', () => {
    // An admin puts c on W41 where the order said a.
    const leads = [held('2026-W38', 'a')];
    const filled = [
      ...leads,
      ...plannedWeeksBefore(people, leads, [], '2026-W41').map((w) => held(w.week_key, w.user_id)),
      held('2026-W41', 'c'),
    ];
    const plan = planWeekLeads(people, filled, [], '2026-W39', 4);
    expect(plan.map((w) => [w.week_key, w.user_id, w.confirmed])).toEqual([
      ['2026-W39', 'b', true],
      ['2026-W40', 'c', true],
      ['2026-W41', 'c', true],
      ['2026-W42', 'a', false],
    ]);
  });
});
