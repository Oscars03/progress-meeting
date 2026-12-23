'use client';

import { useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { deleteWeeklyUpdateAction, saveWeeklyUpdateAction } from '../update-actions';
import { usePrefs } from '@/lib/ui/prefs';
import { useConfirm } from '@/lib/ui/confirm';
import { useToast } from '@/lib/ui/toast';
import type { TranslationKey, TranslationVars } from '@/lib/ui/i18n';

export type TaskRow = {
  id: string;
  title: string;
  status: string;
  dueDate: string;
  overdue: boolean;
  progressPct: number;
  /** A project with subtasks: its figure is their average, not set here. */
  rolledUp: boolean;
  ownerName: string;
  isMine: boolean;
  /** Whose work it is -- assignees, or the owner when nobody is assigned. */
  workerIds: string[];
  editable: boolean;
  current: {
    /** The stored report, so it can be taken back as well as rewritten. */
    id: string;
    rowVersion: number;
    summary: string;
    risks: string;
    nextPlan: string;
    progressPct: number;
  } | null;
  /** Weeks since the most recent update; null when there has never been one. */
  staleWeeks: number | null;
  history: { key: string; reported: boolean }[];
};

type Draft = { progressPct: number; summary: string; risks: string; nextPlan: string };

function staleLabel(row: TaskRow): { key: TranslationKey; vars?: TranslationVars; tone: string } {
  if (row.current) return { key: 'weekly.reported', tone: 'bg-green-50 text-green-700' };
  if (row.staleWeeks === null) return { key: 'weekly.never', tone: 'bg-red-50 text-red-700' };
  if (row.staleWeeks <= 1) return { key: 'weekly.stale1', tone: 'bg-amber-50 text-amber-800' };
  return { key: 'weekly.staleN', vars: { n: row.staleWeeks }, tone: 'bg-red-50 text-red-700' };
}

export default function WeeklyBoard({
  rows,
  weekKey,
  historyKeys,
  filterBy,
  people,
}: {
  rows: TaskRow[];
  weekKey: string;
  historyKeys: string[];
  /** "mine" for a student; "person" for whoever reads everybody's reports. */
  filterBy: 'mine' | 'person';
  people: { id: string; name: string }[];
}) {
  const { t } = usePrefs();
  const ask = useConfirm();
  const router = useRouter();
  const toast = useToast();
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** The report the open form was filled from: its version, or null for none. */
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  // On by default only for somebody who has work of their own to report.
  // Switched on for a student with nothing assigned, it hid every task behind
  // a page that said there was nothing to report.
  const [onlyMine, setOnlyMine] = useState(() => filterBy === 'mine' && rows.some((r) => r.isMine));
  const [personId, setPersonId] = useState('');

  const visible =
    filterBy === 'mine'
      ? onlyMine
        ? rows.filter((r) => r.isMine)
        : rows
      : personId
        ? rows.filter((r) => r.workerIds.includes(personId))
        : rows;
  const hidden = rows.length - visible.length;
  const personName = people.find((p) => p.id === personId)?.name ?? '';
  const pending = visible.filter((r) => !r.current).length;

  const startEdit = (row: TaskRow) => {
    setError(null);
    setOpenId(row.id);
    setOpenedAt(row.current?.rowVersion ?? null);
    setDraft({
      progressPct: row.rolledUp ? row.progressPct : row.current?.progressPct ?? row.progressPct,
      summary: row.current?.summary ?? '',
      risks: row.current?.risks ?? '',
      nextPlan: row.current?.nextPlan ?? '',
    });
  };

  const removeReport = async (row: TaskRow) => {
    if (!row.current) return;
    if (!(await ask(t('weekly.confirmDeleteReport'), { danger: true }))) return;
    setError(null);
    startTransition(async () => {
      try {
        const res = await deleteWeeklyUpdateAction(row.current!.id, row.current!.rowVersion);
        if (!res.ok) {
          setError(t(res.error, res.vars));
          return;
        }
        toast(t('weekly.reportDeleted', { title: row.title }));
        router.refresh();
      } catch {
        setError(t('error.generic'));
      }
    });
  };

  const save = (row: TaskRow) => {
    if (!draft) return;
    if (!draft.summary.trim()) {
      setError(t('weekly.summaryRequired'));
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const res = await saveWeeklyUpdateAction({
          taskId: row.id,
          progressPct: draft.progressPct,
          summary: draft.summary,
          risks: draft.risks,
          nextPlan: draft.nextPlan,
          weekKey,
          // The one on screen: either what the form was filled from, or the
          // newer one shown above it.
          rowVersion: row.current?.rowVersion ?? null,
        });
        if (!res.ok) {
          setError(t(res.error, res.vars));
          return;
        }
        setOpenId(null);
        setDraft(null);
        toast(t('weekly.savedFor', { title: row.title }));
        router.refresh();
      } catch {
        setError(t('error.generic'));
      }
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 bg-white rounded-xl border border-gray-100 shadow-sm">
        <div className="text-sm text-gray-600">
          {visible.length === 0 ? (
            // "All reported" over an empty list reads as an achievement when in
            // fact there was nothing to report -- and "nothing to report" is
            // wrong too when the filter is what emptied it.
            <span className="text-gray-500">
              {hidden > 0 ? t('weekly.hiddenByFilter', { n: hidden }) : t('weekly.emptyView')}
            </span>
          ) : pending === 0 ? (
            <span className="text-green-700 font-medium">{t('weekly.allReported')}</span>
          ) : (
            <>
              {t('weekly.pendingLabel')}{' '}
              <span className="font-semibold text-gray-900 tabular-nums">{pending}</span>{' '}
              {t('weekly.pendingUnit')}
            </>
          )}
        </div>
        {filterBy === 'mine' ? (
          <label className="flex items-center gap-2 text-sm text-gray-600">
            <input
              type="checkbox"
              checked={onlyMine}
              onChange={(e) => setOnlyMine(e.target.checked)}
              className="rounded border-gray-300"
            />
            {t('weekly.onlyMine')}
          </label>
        ) : (
          <label className="flex items-center gap-2 text-sm text-gray-600">
            {t('weekly.filterPerson')}
            <select
              value={personId}
              onChange={(e) => setPersonId(e.target.value)}
              className="px-2 py-1.5 border border-gray-300 rounded-lg text-sm text-gray-900 bg-white"
            >
              <option value="">{t('weekly.everyone')}</option>
              {people.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.name}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      {error && (
        <div role="alert" className="p-3 text-sm rounded-lg border text-red-800 bg-red-50 border-red-200">
          {error}
        </div>
      )}

      {visible.length === 0 ? (
        <p className="p-6 bg-white rounded-xl border border-gray-100 text-sm text-gray-500">
          {hidden === 0
            ? t('weekly.noneOpen')
            : filterBy === 'mine'
              ? t('weekly.noneMine')
              : t('weekly.nonePerson', { name: personName })}
        </p>
      ) : (
        <ul className="space-y-3">
          {visible.map((row) => {
            const stale = staleLabel(row);
            const editing = openId === row.id;
            // Somebody else reported on this task while the form was open.
            const changedSince =
              editing && row.current !== null && row.current.rowVersion !== openedAt;

            return (
              <li
                key={row.id}
                className="p-4 bg-white rounded-xl border border-gray-100 shadow-sm space-y-3"
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                  <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${stale.tone}`}>
                    {t(stale.key, stale.vars)}
                  </span>
                  <h3 className="font-semibold text-gray-900 flex-1 min-w-48">{row.title}</h3>
                  <span className="text-xs text-gray-500">{row.ownerName}</span>
                  {row.dueDate && (
                    <span
                      className={`text-xs tabular-nums ${
                        row.overdue ? 'text-red-600 font-medium' : 'text-gray-500'
                      }`}
                    >
                      {t('weekly.dueOn', { date: row.dueDate })}
                    </span>
                  )}
                  {row.editable && (
                    <button
                      onClick={() => (editing ? setOpenId(null) : startEdit(row))}
                      className="text-sm text-blue-600 hover:underline ml-auto"
                    >
                      {editing ? t('weekly.close') : row.current ? t('weekly.edit') : t('weekly.fill')}
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-3">
                  <div className="flex-1 h-1.5 bg-gray-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-600 rounded-full"
                      style={{ width: `${row.progressPct}%` }}
                    />
                  </div>
                  <span className="text-xs text-gray-500 tabular-nums w-10 text-right">
                    {row.progressPct}%
                  </span>
                  <div className="flex items-center gap-1" title={t('weekly.historyTitle')}>
                    {row.history.map((h) => (
                      // role="img": a screen reader ignores aria-label on a
                      // bare span, so the six weeks used to be read as nothing.
                      <span
                        key={h.key}
                        role="img"
                        aria-label={t(h.reported ? 'weekly.historyReported' : 'weekly.historyMissing', {
                          week: h.key,
                        })}
                        className={`w-2 h-4 rounded-sm ${
                          h.reported ? 'bg-blue-600' : 'bg-gray-200'
                        }`}
                      />
                    ))}
                  </div>
                </div>

                {changedSince && (
                  <p
                    role="status"
                    className="p-2.5 text-sm rounded-lg border bg-amber-50 text-amber-800 border-amber-200"
                  >
                    {t('weekly.changedSince')}
                  </p>
                )}

                {row.current && (!editing || changedSince) && (
                  <dl className="text-sm space-y-1 pt-2 border-t border-gray-100" data-report>
                    <div className="flex gap-2">
                      <dt className="text-gray-500 shrink-0">{t('weekly.doneLabel')}</dt>
                      <dd className="text-gray-900">{row.current.summary}</dd>
                    </div>
                    {row.current.risks && (
                      <div className="flex gap-2">
                        <dt className="text-gray-500 shrink-0">{t('weekly.blockedLabel')}</dt>
                        <dd className="text-amber-800">{row.current.risks}</dd>
                      </div>
                    )}
                    {row.current.nextPlan && (
                      <div className="flex gap-2">
                        <dt className="text-gray-500 shrink-0">{t('weekly.nextWeekLabel')}</dt>
                        <dd className="text-gray-900">{row.current.nextPlan}</dd>
                      </div>
                    )}

                    {/* A report filed against the wrong task or week could be
                        rewritten but never taken back -- and since there is one
                        row per task per week, it also kept the week from ever
                        reading as "not reported yet". */}
                    {row.editable && !editing && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={() => removeReport(row)}
                          disabled={isPending}
                          className="text-xs text-red-600 hover:underline disabled:opacity-50"
                        >
                          {t('weekly.deleteReport')}
                        </button>
                      </div>
                    )}
                  </dl>
                )}

                {editing && draft && (
                  <div className="pt-3 border-t border-gray-100 space-y-3">
                    {row.rolledUp ? (
                      <div>
                        <div className="text-xs font-medium text-gray-600 mb-1">
                          {t('weekly.progress', { pct: draft.progressPct })}
                        </div>
                        <p className="text-xs text-gray-500">{t('weekly.rolledUp')}</p>
                      </div>
                    ) : (
                    <div>
                      <label
                        className="block text-xs font-medium text-gray-600 mb-1"
                        htmlFor={`pct-${row.id}`}
                      >
                        {t('weekly.progress', { pct: draft.progressPct })}
                      </label>
                      <input
                        id={`pct-${row.id}`}
                        type="range"
                        min={0}
                        max={100}
                        step={5}
                        value={draft.progressPct}
                        onChange={(e) =>
                          setDraft({ ...draft, progressPct: Number(e.target.value) })
                        }
                        className="w-full"
                      />
                    </div>
                    )}

                    <div>
                      <label
                        className="block text-xs font-medium text-gray-600 mb-1"
                        htmlFor={`sum-${row.id}`}
                      >
                        {t('weekly.summaryField')}
                      </label>
                      <textarea
                        id={`sum-${row.id}`}
                        rows={2}
                        value={draft.summary}
                        onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
                      />
                    </div>

                    <div>
                      <label
                        className="block text-xs font-medium text-gray-600 mb-1"
                        htmlFor={`risk-${row.id}`}
                      >
                        {t('weekly.risksField')}
                      </label>
                      <textarea
                        id={`risk-${row.id}`}
                        rows={2}
                        value={draft.risks}
                        onChange={(e) => setDraft({ ...draft, risks: e.target.value })}
                        placeholder={t('weekly.risksPlaceholder')}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
                      />
                    </div>

                    <div>
                      <label
                        className="block text-xs font-medium text-gray-600 mb-1"
                        htmlFor={`next-${row.id}`}
                      >
                        {t('weekly.nextField')}
                      </label>
                      <textarea
                        id={`next-${row.id}`}
                        rows={2}
                        value={draft.nextPlan}
                        onChange={(e) => setDraft({ ...draft, nextPlan: e.target.value })}
                        className="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm text-gray-900"
                      />
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        onClick={() => save(row)}
                        disabled={isPending}
                        className="btn btn-primary"
                      >
                        {isPending ? t('common.saving') : t('weekly.save')}
                      </button>
                      <span className="text-xs text-gray-500">{t('weekly.oneReport')}</span>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <p className="text-xs text-gray-500">
        {t('weekly.legend', { from: historyKeys[historyKeys.length - 1], to: historyKeys[0] })}
      </p>
    </div>
  );
}
