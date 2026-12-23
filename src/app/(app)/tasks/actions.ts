'use server';

import { revalidatePath } from 'next/cache';
import { SheetRepo } from '@/lib/db/sheet-repo';
import { requireSession, AuthorizationError } from '@/lib/auth-guard';
import {
  canAddOwnWork,
  canAddSubproject,
  canAssignWork,
  canChangePeople,
  canEditDetails,
  canEditWork,
  canRemoveWork,
} from '@/lib/task-rights';
import type { TaskRoundRecord, UserRecord } from '@/lib/db/schema';
import { isMember } from '@/lib/members';
import { assigneesOf } from './tracker-model';
import { toResult, type ActionResult } from '@/lib/action-result';
import { UserError } from '@/lib/user-error';
import type { TaskRecord, TaskUpdateRecord, WeekLeadRecord } from '@/lib/db/schema';
import { weekKey } from '@/lib/week';
import { MAX_SUBTASKS, MAX_SUBTASK_TITLE, isDay, isTaskTag } from '@/lib/tracker';
import { TASK_STATUSES, type TaskStatus } from './statuses';

function assertStatus(value: string): asserts value is TaskStatus {
  if (!(TASK_STATUSES as readonly string[]).includes(value)) {
    throw new UserError('error.invalidValue', { value });
  }
}

function revalidateTasks() {
  revalidatePath('/tasks');
  revalidatePath('/tasks/weekly');
  revalidatePath('/dashboard');
}

/** '' or a real YYYY-MM-DD; anything else is refused rather than stored. */
function readDay(value: string | undefined): string {
  const day = (value ?? '').trim();
  if (day && !isDay(day)) throw new UserError('error.invalidValue', { value: day });
  return day;
}

function assertDateOrder(start: string, due: string) {
  if (start && due && due < start) throw new UserError('tasks.dueBeforeStart');
}

function readTag(value: string | undefined): string {
  const tag = (value ?? '').trim();
  if (tag && !isTaskTag(tag)) throw new UserError('error.invalidValue', { value: tag });
  return tag;
}

/** The round has to exist; '' means none. */
async function readRound(value: string | undefined): Promise<string> {
  const id = (value ?? '').trim();
  if (!id) return '';
  const rounds = await SheetRepo.find<TaskRoundRecord>('task_rounds');
  if (!rounds.some((r) => r.id === id)) throw new UserError('tasks.roundMissing');
  return id;
}

/** Who asked for it. Only a professor can be named. */
async function readAssigner(value: string | undefined): Promise<string> {
  if (!value) return '';
  const users = await SheetRepo.find<UserRecord>('users');
  const named = users.find((u) => u.id === value);
  if (!named || named.role !== 'professor') {
    throw new UserError('tasks.assignerMustBeProfessor');
  }
  return named.id;
}

/**
 * The people a piece of work is changed to be for. Somebody has to be named,
 * and each one must be in the lab -- or already on the work, so that someone
 * who has since left can be kept on it, or taken off, but not added back.
 */
async function readAssignees(requested: string[], current: string[]): Promise<string[]> {
  const ids = [...new Set(Array.isArray(requested) ? requested.map(String) : [])].filter(Boolean);
  if (ids.length === 0) throw new UserError('tasks.assigneeRequired');
  const users = await SheetRepo.find<UserRecord>('users');
  for (const id of ids) {
    if (current.includes(id)) continue;
    const user = users.find((u) => u.id === id);
    if (!user || !isMember(user)) throw new UserError('error.invalidValue', { value: id });
  }
  return ids;
}

/**
 * The new-project form's subtask lines, made safe to create: trimmed and
 * capped, blanks dropped, and no more than a project may start with.
 */
function subtaskLines(lines: string[] | undefined): string[] {
  const out = (lines ?? [])
    .map((line) => String(line ?? '').trim().slice(0, MAX_SUBTASK_TITLE))
    .filter(Boolean);
  if (out.length > MAX_SUBTASKS) throw new UserError('tasks.tooManySubtasks', { max: MAX_SUBTASKS });
  return out;
}

export async function updateTaskStatus(
  taskId: string,
  newStatus: string,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();
    assertStatus(newStatus);

    const task = await SheetRepo.findOne<TaskRecord>('tasks', taskId);
    if (!task) throw new UserError('error.notFound');

    if (!canEditWork(actor, task)) {
      throw new AuthorizationError();
    }

    await SheetRepo.update<TaskRecord>(
      'tasks',
      taskId,
      { status: newStatus },
      rowVersion,
      actor.id
    );

    revalidateTasks();
  });
}

export async function createTask(data: {
  title: string;
  details?: string;
  due_date?: string;
  start_date?: string;
  round_id?: string;
  category?: string;
  priority?: string;
  status?: string;
  assignee_ids?: string[];
  assigner_id?: string;
  /**
   * Subtasks to start a new project with, one title per entry. Each becomes a
   * subtask of its own -- for the same people, with no dates yet.
   */
  subtasks?: string[];
  /** The project this is a subtask of; absent for a project of its own. */
  parent_id?: string;
}): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();
    if (!canAddOwnWork(actor)) throw new AuthorizationError();

    // A sub-project hangs under its parent on the board, not in a round of its
    // own, and carries no tag: both are the parent's.
    const parentId = data.parent_id?.trim() ?? '';
    if (parentId) {
      const parent = await SheetRepo.findOne<TaskRecord>('tasks', parentId);
      if (!parent) throw new UserError('tasks.parentMissing');
      if (parent.parent_id) throw new UserError('tasks.noNestedSubprojects');
      if (!canAddSubproject(actor, parent)) throw new AuthorizationError();
    }

    const title = data.title?.trim();
    if (!title) throw new UserError('tasks.titleRequired');

    const status = data.status?.trim() || 'not_started';
    assertStatus(status);

    // Giving work to somebody else stays with the advisors; writing down your
    // own does not. A student's list is therefore always just themselves.
    // An advisor's has to name somebody: the tracker exists to say who is
    // doing what, and a row that answers "nobody" says nothing.
    const requested = [...new Set(data.assignee_ids ?? [])].filter(Boolean);
    const assignees = canAssignWork(actor) ? requested : [actor.id];
    if (assignees.length === 0) throw new UserError('tasks.assigneeRequired');

    const start = readDay(data.start_date);
    const due = readDay(data.due_date);
    assertDateOrder(start, due);

    const [round, assigner] = await Promise.all([
      parentId ? '' : readRound(data.round_id),
      readAssigner(data.assigner_id),
    ]);
    // A subtask has no subtasks, so lines sent with one are not taken.
    const lines = parentId ? [] : subtaskLines(data.subtasks);

    const created = await SheetRepo.insert(
      'tasks',
      {
        title,
        details: data.details?.trim() ?? '',
        owner_id: actor.id,
        assignee_ids: assignees,
        assigner_id: assigner,
        due_date: due,
        start_date: start,
        round_id: round,
        priority: data.priority ?? 'medium',
        progress_pct: 0,
        status,
        overdue_flag: false,
        category: parentId ? '' : readTag(data.category),
        project: '',
        meeting_id: '',
        links: [],
        // The old checklist column. Subtasks are rows of their own now.
        subtasks: [],
        progress_at: '',
        parent_id: parentId,
      },
      actor.id
    );

    for (const line of lines) {
      await SheetRepo.insert(
        'tasks',
        {
          title: line,
          details: '',
          owner_id: actor.id,
          assignee_ids: assignees,
          assigner_id: assigner,
          due_date: '',
          start_date: '',
          round_id: '',
          priority: 'medium',
          progress_pct: 0,
          status: 'not_started',
          overdue_flag: false,
          category: '',
          project: '',
          meeting_id: '',
          links: [],
          subtasks: [],
          progress_at: '',
          parent_id: created.id,
        },
        actor.id
      );
    }

    revalidateTasks();
  });
}

export async function updateTaskDetails(
  taskId: string,
  data: {
    title?: string;
    details?: string;
    due_date?: string;
    start_date?: string;
    round_id?: string;
    category?: string;
    priority?: string;
    assignee_ids?: string[];
    assigner_id?: string;
  },
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();

    const task = await SheetRepo.findOne<TaskRecord>('tasks', taskId);
    if (!task) throw new UserError('error.notFound');
    if (!canEditDetails(actor, task)) throw new AuthorizationError();

    const updates: Partial<TaskRecord> = {};
    if (data.title !== undefined) {
      const title = data.title.trim();
      if (!title) throw new UserError('tasks.titleRequired');
      updates.title = title;
    }
    if (data.details !== undefined) updates.details = data.details.trim();
    if (data.priority !== undefined) updates.priority = data.priority;
    // A sub-project's round and tag are its parent's; the form does not offer
    // them, and one sent anyway is not stored.
    const sub = Boolean(task.parent_id);
    if (data.category !== undefined && !sub) updates.category = readTag(data.category);
    if (data.due_date !== undefined) updates.due_date = readDay(data.due_date);
    if (data.start_date !== undefined) updates.start_date = readDay(data.start_date);
    assertDateOrder(
      updates.start_date ?? task.start_date ?? '',
      updates.due_date ?? task.due_date ?? ''
    );
    if (data.round_id !== undefined && !sub) updates.round_id = await readRound(data.round_id);

    // Who the work is for: an advisor on anything, a student on work they
    // wrote down themselves (canChangePeople).
    if (data.assignee_ids !== undefined) {
      if (!canChangePeople(actor, task)) throw new AuthorizationError();
      updates.assignee_ids = await readAssignees(data.assignee_ids, assigneesOf(task));
    }
    if (data.assigner_id !== undefined) updates.assigner_id = await readAssigner(data.assigner_id);

    await SheetRepo.update<TaskRecord>(
      'tasks',
      taskId,
      updates,
      rowVersion,
      actor.id
    );

    revalidateTasks();
  });
}

/**
 * Set how far along a piece of work is.
 *
 * The quick path, from the tracker: the weekly report still carries the
 * account of *what* was done. Status follows the figure where it obviously
 * should -- 100% is finished, and anything above nothing has started -- so the
 * two cannot disagree on the board.
 */
export async function setTaskProgress(
  taskId: string,
  progressPct: number,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();

    const task = await SheetRepo.findOne<TaskRecord>('tasks', taskId);
    if (!task) throw new UserError('error.notFound');
    if (!canEditWork(actor, task)) throw new AuthorizationError();

    // A project with subtasks takes their average, so a figure of its own
    // would be overwritten on the next render -- refused, not taken and lost.
    const tasks = await SheetRepo.find<TaskRecord>('tasks', { fresh: true });
    if (tasks.some((t) => t.parent_id === taskId)) throw new UserError('tasks.progressFromSubs');

    const n = Math.round(Number(progressPct));
    if (!Number.isFinite(n)) throw new UserError('error.invalidValue', { value: String(progressPct) });
    const progress = Math.min(100, Math.max(0, n));

    const fields: Partial<TaskRecord> = { progress_pct: progress, progress_at: new Date().toISOString() };
    if (progress === 100) fields.status = 'done';
    else if (task.status === 'done') fields.status = 'in_progress';
    else if (progress > 0 && task.status !== 'in_progress') fields.status = 'in_progress';

    await SheetRepo.update<TaskRecord>('tasks', taskId, fields, rowVersion, actor.id);

    revalidateTasks();
  });
}

/**
 * Remove a piece of work, and the weekly reports written about it.
 *
 * There was no way to remove one at all: work could be created, moved and
 * edited, and then stayed on the board for good. A list nobody can prune stops
 * being read.
 *
 * Its progress reports go with it. They are statements *about this task* and
 * mean nothing without it -- left behind they would be the same orphan the
 * calendar had when a poll was deleted and its meeting stayed.
 */
export async function deleteTask(taskId: string, rowVersion: number): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();

    const task = await SheetRepo.findOne<TaskRecord>('tasks', taskId);
    if (!task) throw new UserError('error.notFound');

    const leads = await SheetRepo.find<WeekLeadRecord>('week_leads');
    if (!canRemoveWork(actor, task, weekKey(), leads)) throw new AuthorizationError();

    // Refused rather than taken along: each sub-project has people, reports
    // and a remover of its own, and one press should not quietly take work
    // that the person pressing could not have deleted one by one.
    const tasks = await SheetRepo.find<TaskRecord>('tasks', { fresh: true });
    const subs = tasks.filter((t) => t.parent_id === taskId).length;
    if (subs > 0) throw new UserError('tasks.hasSubprojects', { n: subs });

    // The task first: it is the write that checks the version. Last, a board
    // somebody had left open threw the reports away and then kept the task.
    await SheetRepo.delete('tasks', taskId, rowVersion, actor.id);

    const updates = await SheetRepo.find<TaskUpdateRecord>('task_updates', { fresh: true });
    await SheetRepo.deleteMany(
      'task_updates',
      updates
        .filter((u) => u.task_id === taskId)
        .map((u) => ({ id: u.id, expectedVersion: u.row_version })),
      actor.id
    );

    revalidateTasks();
  });
}
