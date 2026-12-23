'use server';

import { revalidatePath } from 'next/cache';
import { SheetRepo } from '@/lib/db/sheet-repo';
import { requireSession } from '@/lib/auth-guard';
import { weekKey } from '@/lib/week';
import { toResult, type ActionResult } from '@/lib/action-result';
import { UserError } from '@/lib/user-error';
import type { TaskRecord, TaskUpdateRecord, WeekLeadRecord } from '@/lib/db/schema';
import { canRecordProgress } from '@/lib/task-rights';
import { rollUpProgress } from '@/lib/tracker';

function clampPct(value: unknown): number {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

/**
 * Record this week's progress on one task.
 *
 * One row per task per week: submitting again replaces the week's entry rather
 * than appending, so a task cannot show two different figures for the same
 * week and the history stays one row per week per task.
 *
 * Several people may report on one task -- everybody it is assigned to, and the
 * week's lead -- so replacing is only for the report the person had in front of
 * them. `rowVersion` says which that was, or null when the week had none. One
 * written or changed since is a conflict: it used to be replaced, and the first
 * person had already been told theirs was saved.
 *
 * The task's own progress_pct is kept in step, because that is what the board
 * and the dashboard read -- otherwise the weekly report and the board would
 * disagree about the same task.
 */
export async function saveWeeklyUpdateAction(input: {
  taskId: string;
  progressPct: number;
  summary: string;
  risks: string;
  nextPlan: string;
  weekKey?: string;
  rowVersion: number | null;
}): Promise<ActionResult> {
  return toResult(() => saveWeeklyUpdate(input));
}

async function saveWeeklyUpdate(input: {
  taskId: string;
  progressPct: number;
  summary: string;
  risks: string;
  nextPlan: string;
  weekKey?: string;
  rowVersion: number | null;
}) {
  const actor = await requireSession();

  const taskId = input.taskId;
  if (!taskId) throw new UserError('error.notFound');

  const summary = (input.summary ?? '').trim();
  if (!summary) throw new UserError('weekly.summaryRequired');

  const key = input.weekKey?.trim() || weekKey();

  const [tasks, updates, leads] = await Promise.all([
    SheetRepo.find<TaskRecord>('tasks'),
    SheetRepo.find<TaskUpdateRecord>('task_updates'),
    SheetRepo.find<WeekLeadRecord>('week_leads'),
  ]);

  const task = tasks.find((t) => t.id === taskId);
  if (!task) throw new UserError('error.notFound');

  if (!canRecordProgress(actor, task, key, leads)) {
    throw new UserError('error.roleRequired');
  }

  // A project with subtasks is as far along as they are on average; the
  // report records that figure, whatever the form sent.
  const rolled = rollUpProgress(
    tasks
      .filter((t) => t.parent_id === taskId)
      .map((t) => ({ status: t.status, progress: clampPct(t.progress_pct) }))
  );
  const progress = rolled ?? clampPct(input.progressPct);

  const existing = updates.find((u) => u.task_id === taskId && u.week_key === key);

  const fields = {
    progress_pct: progress,
    summary,
    risks: (input.risks ?? '').trim(),
    next_plan: (input.nextPlan ?? '').trim(),
    updated_by: actor.id,
  };

  // The same words sent twice -- a second press, an answer that got lost -- are
  // saved already, not a conflict.
  const alreadySaved = (row: TaskUpdateRecord) =>
    row.summary === fields.summary &&
    (row.risks ?? '') === fields.risks &&
    (row.next_plan ?? '') === fields.next_plan &&
    clampPct(row.progress_pct) === progress;

  if (existing) {
    if (!alreadySaved(existing)) {
      if (input.rowVersion === null) throw new UserError('error.conflict');
      await SheetRepo.update<TaskUpdateRecord>(
        'task_updates',
        existing.id,
        fields,
        input.rowVersion,
        actor.id
      );
    }
  } else {
    // The report on their screen has been deleted since.
    if (input.rowVersion !== null) throw new UserError('error.conflict');

    // One row per task per week, checked again inside the write: somebody else
    // may be saving the first report of the week at this same moment.
    const id = crypto.randomUUID();
    const saved = await SheetRepo.insert(
      'task_updates',
      { id, task_id: taskId, week_key: key, ...fields },
      actor.id,
      { uniqueBy: { task_id: taskId, week_key: key } }
    );
    if (saved.id !== id && !alreadySaved(saved as unknown as TaskUpdateRecord)) {
      throw new UserError('error.conflict');
    }
  }

  // Only this week's figure is the task's *current* progress. Correcting an
  // earlier week is history, and letting it write through would drag a task
  // that has since reached 80% back to whatever it was in that week.
  // A rolled-up figure is never stored on the project: it is worked out from
  // the subtasks each time, and a stored copy would only go stale.
  const isCurrentWeek = key === weekKey();
  if (rolled === null && isCurrentWeek && clampPct(task.progress_pct) !== progress) {
    await SheetRepo.update<TaskRecord>(
      'tasks',
      taskId,
      { progress_pct: progress },
      task.row_version,
      actor.id
    );
  }

  revalidatePath('/tasks');
  revalidatePath('/tasks/weekly');
  revalidatePath('/dashboard');
}

/**
 * Take back a week's progress report.
 *
 * One could be written and rewritten but never removed, so a report filed
 * against the wrong task or the wrong week stayed in the record for good --
 * and because there is one row per task per week, it also blocked the week
 * from reading as "not reported yet".
 *
 * Whoever could have written it can withdraw it: the person the work belongs
 * to, whoever led the week it covers, or an advisor. Judged on the week the
 * report is *for*, like writing one.
 */
export async function deleteWeeklyUpdateAction(
  updateId: string,
  rowVersion: number
): Promise<ActionResult> {
  return toResult(async () => {
    const actor = await requireSession();

    const update = await SheetRepo.findOne<TaskUpdateRecord>('task_updates', updateId);
    if (!update) throw new UserError('error.notFound');

    const [tasks, leads] = await Promise.all([
      SheetRepo.find<TaskRecord>('tasks'),
      SheetRepo.find<WeekLeadRecord>('week_leads'),
    ]);

    const task = tasks.find((t) => t.id === update.task_id);
    if (!task) throw new UserError('error.notFound');

    if (!canRecordProgress(actor, task, update.week_key, leads)) {
      throw new UserError('error.forbidden');
    }

    await SheetRepo.delete('task_updates', updateId, rowVersion, actor.id);

    revalidatePath('/tasks');
    revalidatePath('/tasks/weekly');
    revalidatePath('/dashboard');
  });
}
