/**
 * The Turso backend, against the database engine Turso is made from, in a file.
 *
 * What is pinned here is that it means the same as the sheet: the same rows
 * back, the same refusals, the same audit trail. The app cannot tell which one
 * it is talking to, so a difference would only show as something going wrong.
 *
 * What a file cannot show is the network: how long a trip takes, and what
 * Turso's servers do when many write at once.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '@libsql/client';
import type { sheets_v4 } from 'googleapis';
import { ConflictError, NotFoundError } from '../lib/db/errors';
import { TursoBackend } from '../lib/db/turso-backend';
import { setDb } from '../lib/db/turso-client';
import { TABLES, applyTursoSchema, ident, insertStatements } from '../lib/db/turso-schema';
import { WouldEraseError, compare, copyToSheet, copyToTurso, readSheet, readTurso, type Snapshot } from '../lib/db/turso-sync';
import { SCHEMAS, type TableName } from '../lib/db/schema';
import { trimAppLog } from '../lib/app-log-retention';
import { toLogRow } from '../lib/app-log';

const api = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../lib/db/sheet-client', () => ({
  getSheetsApi: async () => api.current,
  getSpreadsheetId: () => 'fake',
}));

const folder = mkdtempSync(join(tmpdir(), 'turso-test-'));
let db: Client;

beforeAll(async () => {
  db = createClient({ url: `file:${join(folder, 'test.db').replaceAll('\\', '/')}` });
  setDb(db);
  await applyTursoSchema(db);
});

afterAll(() => {
  setDb(null);
  db.close();
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // Windows lets go of the file a little after it is closed. It is in the
    // temporary folder either way.
  }
});

beforeEach(async () => {
  await db.batch(TABLES.map((t) => `DELETE FROM ${ident(t)}`), 'write');
});

const audit = async () => (await TursoBackend.find('audit_log')) as unknown as Record<string, unknown>[];

describe('a row', () => {
  it('comes back as the sheet would give it', async () => {
    const made = await TursoBackend.insert(
      'tasks',
      { title: 'เขียนบทที่ 2', assignee_ids: ['u1', 'u2'], overdue_flag: false, progress_pct: 40 },
      'u1'
    );
    const [row] = await TursoBackend.find('tasks');

    expect(row).toMatchObject({
      id: made.id,
      title: 'เขียนบทที่ 2',
      assignee_ids: ['u1', 'u2'],
      overdue_flag: false,
      progress_pct: '40', // a cell is text, and so is this
      due_date: '',
      row_version: 1,
      created_by: 'u1',
    });
  });

  // Guessed from the text, these came back as true and as an object, and the
  // page showing them stopped rendering for everybody.
  it('keeps words that look like data as the words they are', async () => {
    await TursoBackend.insert('users', { name: 'TRUE', email: 'a@x', active: true });
    await TursoBackend.insert('feedback', { body: '{"error":"x"}' });

    expect((await TursoBackend.find('users'))[0]).toMatchObject({ name: 'TRUE', active: true });
    expect((await TursoBackend.find('feedback'))[0]).toMatchObject({ body: '{"error":"x"}' });
  });

  it('keeps the order it was added in, whatever happens to it after', async () => {
    const a = await TursoBackend.insert('topics', { title: 'a' });
    await TursoBackend.insert('topics', { title: 'b' });
    await TursoBackend.insert('topics', { title: 'c' });
    await TursoBackend.update('topics', a.id, { title: 'a2' }, 1);

    expect((await TursoBackend.find('topics')).map((r) => (r as never as { title: string }).title)).toEqual(['a2', 'b', 'c']);
  });

  it('is null when there is none', async () => {
    expect(await TursoBackend.findOne('users', 'nobody')).toBeNull();
  });
});

describe('writing', () => {
  it('moves the version on, and records what changed and who did it', async () => {
    const row = await TursoBackend.insert('topics', { title: 'a', details: 'kept' }, 'u1');
    const after = await TursoBackend.update('topics', row.id, { title: 'b', no_such_column: 'x' }, 1, 'u2');

    expect(after).toMatchObject({ title: 'b', details: 'kept', row_version: 2 });
    expect(await TursoBackend.findOne('topics', row.id)).toMatchObject({ title: 'b', details: 'kept', row_version: 2 });

    const [insert, update] = await audit();
    expect(insert).toMatchObject({ action: 'INSERT', entity: 'topics', entity_id: row.id, actor_id: 'u1' });
    expect(update).toMatchObject({ action: 'UPDATE', entity: 'topics', entity_id: row.id, actor_id: 'u2' });
    expect(update.old).toMatchObject({ title: 'a', row_version: 1 });
    expect(update.new).toMatchObject({ title: 'b', row_version: 2 });
  });

  it('refuses a version that is not the current one, and writes nothing', async () => {
    const row = await TursoBackend.insert('topics', { title: 'a' });
    await TursoBackend.update('topics', row.id, { title: 'b' }, 1);
    const before = (await audit()).length;

    await expect(TursoBackend.update('topics', row.id, { title: 'c' }, 1)).rejects.toThrow(ConflictError);
    await expect(TursoBackend.delete('topics', row.id, 1)).rejects.toThrow(ConflictError);
    for (const none of [0, Number.NaN, undefined as unknown as number]) {
      await expect(TursoBackend.update('topics', row.id, { title: 'c' }, none)).rejects.toThrow(ConflictError);
    }

    expect(await TursoBackend.findOne('topics', row.id)).toMatchObject({ title: 'b' });
    expect(await audit()).toHaveLength(before);
  });

  it('says so when the row is not there', async () => {
    await expect(TursoBackend.update('topics', 'gone', { title: 'c' }, 1)).rejects.toThrow(NotFoundError);
    await expect(TursoBackend.delete('topics', 'gone', 1)).rejects.toThrow(NotFoundError);
  });

  it('keeps the whole of a deleted row in the audit log', async () => {
    const row = await TursoBackend.insert('topics', { title: 'a', details: 'long' });
    await TursoBackend.delete('topics', row.id, 1, 'u9');

    expect(await TursoBackend.find('topics')).toHaveLength(0);
    const last = (await audit()).at(-1)!;
    expect(last).toMatchObject({ action: 'DELETE', entity_id: row.id, actor_id: 'u9' });
    expect(last.old).toMatchObject({ title: 'a', details: 'long' });
  });

  it('does several or none', async () => {
    const a = await TursoBackend.insert('topics', { title: 'a' });
    const b = await TursoBackend.insert('topics', { title: 'b' });
    const before = (await audit()).length;

    await expect(
      TursoBackend.updateMany('topics', [
        { id: a.id, fields: { title: 'A' }, expectedVersion: 1 },
        { id: b.id, fields: { title: 'B' }, expectedVersion: 7 },
      ])
    ).rejects.toThrow(ConflictError);
    await expect(
      TursoBackend.deleteMany('topics', [
        { id: a.id, expectedVersion: 1 },
        { id: b.id, expectedVersion: 7 },
      ])
    ).rejects.toThrow(ConflictError);
    expect((await TursoBackend.find('topics')).map((r) => r.row_version)).toEqual([1, 1]);
    expect(await audit()).toHaveLength(before);

    // One already gone is skipped, as on the sheet.
    await TursoBackend.deleteMany('topics', [
      { id: a.id, expectedVersion: 1 },
      { id: 'gone', expectedVersion: 1 },
    ]);
    expect(await TursoBackend.find('topics')).toHaveLength(1);
  });

  it('lets two rows trade a value that has to stay unique', async () => {
    const a = await TursoBackend.insert('clips', { week_key: '2026-W50' });
    const b = await TursoBackend.insert('clips', { week_key: '2026-W51' });
    await TursoBackend.updateMany('clips', [
      { id: a.id, fields: { week_key: '2026-W51' }, expectedVersion: 1 },
      { id: b.id, fields: { week_key: '2026-W50' }, expectedVersion: 1 },
    ]);
    expect(await TursoBackend.findOne('clips', a.id)).toMatchObject({ week_key: '2026-W51' });
  });
});

describe('something there may only be one of', () => {
  const vote = { slot_id: 's1', user_id: 'u1' };

  it('keeps the first by default, and writes nothing', async () => {
    const first = await TursoBackend.insert('availability_votes', { ...vote, choice: 'yes' }, 'u1', { uniqueBy: vote });
    const second = await TursoBackend.insert('availability_votes', { ...vote, choice: 'no' }, 'u1', { uniqueBy: vote });

    expect(second).toMatchObject({ id: first.id, choice: 'yes' });
    expect(await audit()).toHaveLength(1);
  });

  it('writes onto the first when asked to', async () => {
    const first = await TursoBackend.insert('availability_votes', { ...vote, choice: 'yes' }, 'u1', { uniqueBy: vote });
    const second = await TursoBackend.insert('availability_votes', { ...vote, choice: 'no' }, 'u1', {
      uniqueBy: vote,
      onConflict: 'update',
    });

    expect(second).toMatchObject({ id: first.id, choice: 'no', row_version: 2 });
    expect(await TursoBackend.find('availability_votes')).toHaveLength(1);
    expect((await audit()).at(-1)).toMatchObject({ action: 'UPDATE' });
  });

  it('refuses moving a row onto a value another holds, but not onto an empty one', async () => {
    await TursoBackend.insert('clips', { week_key: '2026-W50' });
    await TursoBackend.insert('clips', { week_key: '' });
    const c = await TursoBackend.insert('clips', { week_key: '2026-W52' });
    const move = (week: string, v: number) =>
      TursoBackend.update('clips', c.id, { week_key: week }, v, 'u1', { uniqueBy: { week_key: week } });

    await expect(move('2026-W50', 1)).rejects.toThrow(ConflictError);
    await expect(move('2026-W52', 1)).resolves.toMatchObject({ row_version: 2 });
    await expect(move('', 2)).resolves.toMatchObject({ week_key: '' });
  });

  it('is refused by the table itself where the caller forgot to ask', async () => {
    await TursoBackend.insert('users', { name: 'a', email: 'A@x.com' });
    await expect(TursoBackend.insert('users', { name: 'b', email: 'a@x.com' })).rejects.toThrow(ConflictError);
  });

  it('does not add a row twice when the same one is sent again', async () => {
    await TursoBackend.insert('meetings', { id: 'm1', title: 'x' });
    await TursoBackend.insert('meetings', { id: 'm1', title: 'x' });
    expect(await TursoBackend.find('meetings')).toHaveLength(1);
  });
});

describe('many at once', () => {
  const twenty = Array.from({ length: 20 }, (_, i) => i);

  it('leaves one row for twenty presses of the same button', async () => {
    const lead = { week_key: '2026-W52' };
    const got = await Promise.all(
      twenty.map((i) => TursoBackend.insert('week_leads', { ...lead, user_id: `u${i}` }, 's', { uniqueBy: lead }))
    );
    expect(await TursoBackend.find('week_leads')).toHaveLength(1);
    expect(new Set(got.map((row) => row.id)).size).toBe(1);
  });

  it('lets one save per version through and tells the rest', async () => {
    const row = await TursoBackend.insert('topics', { title: 'a' });
    const saves = await Promise.allSettled(
      twenty.map((i) => TursoBackend.update('topics', row.id, { title: `t${i}` }, 1))
    );
    const refused = saves.flatMap((s) => (s.status === 'rejected' ? [s.reason] : []));
    expect(refused).toHaveLength(19);
    expect(refused.every((reason) => reason instanceof ConflictError)).toBe(true);
    expect(await audit()).toHaveLength(2);
  });

  // The transaction is given up after five seconds, and the server may be a
  // quarter of a second away.
  it('takes three trips, however many rows there are', async () => {
    const rows = await Promise.all(twenty.map((i) => TursoBackend.insert('topics', { title: String(i) })));
    const trips: ReturnType<typeof vi.spyOn>[] = [];
    const open = db.transaction.bind(db);
    const opened = vi.spyOn(db, 'transaction').mockImplementation(async () => {
      const tx = await open('write');
      trips.push(vi.spyOn(tx, 'batch'), vi.spyOn(tx, 'execute'), vi.spyOn(tx, 'commit'));
      return tx;
    });
    await TursoBackend.deleteMany('topics', rows.map((row) => ({ id: row.id, expectedVersion: 1 })));
    opened.mockRestore();
    expect(trips.reduce((n, spy) => n + spy.mock.calls.length, 0)).toBe(3);
    expect(await TursoBackend.find('topics')).toHaveLength(0);
  });
});

describe('the tables', () => {
  it('gain a new column without losing what they hold', async () => {
    await TursoBackend.insert('topics', { title: 'kept' });
    await db.execute('ALTER TABLE topics DROP COLUMN details');
    // Told, rather than handed the column's name out of every row.
    await expect(TursoBackend.find('topics')).rejects.toThrow(/no such column/);

    await applyTursoSchema(db);
    expect(await TursoBackend.find('topics')).toMatchObject([{ title: 'kept', details: '' }]);
  });
});

describe('the app log', () => {
  it('drops each level at its own age', async () => {
    const now = Date.parse('2026-12-23T00:00:00.000Z');
    const row = (level: 'info' | 'warn' | 'error', daysAgo: number) =>
      toLogRow({ level, event: `${level}-${daysAgo}` }, new Date(now - daysAgo * 864e5));
    const rows = [row('info', 31), row('info', 29), row('error', 31), row('error', 181), row('warn', 179)];
    await db.batch(insertStatements('app_log', rows), 'write');

    process.env.DB_BACKEND = 'turso';
    try {
      expect(await trimAppLog(now)).toEqual({ deleted: 2, kept: 3 });
    } finally {
      delete process.env.DB_BACKEND;
    }
    const left = (await TursoBackend.find('app_log')) as unknown as { event: string }[];
    expect(left.map((r) => r.event)).toEqual(['info-29', 'error-31', 'warn-179']);
  });
});

describe('copying the sheet across', () => {
  function snapshot(tables: Partial<Record<TableName, Record<string, string>[]>>): Snapshot {
    return Object.fromEntries(
      TABLES.map((t) => [
        t,
        (tables[t] ?? []).map((row) => SCHEMAS[t].map((c) => row[c] ?? (c === 'row_version' ? '1' : ''))),
      ])
    ) as Snapshot;
  }
  const sheet = () =>
    snapshot({
      users: [
        { id: 'u2', name: 'ก "quoted", {braces} \\ back', email: 'b@x', active: 'TRUE', row_version: '12' },
        { id: 'u1', name: 'NULL', email: 'a@x', active: 'FALSE' },
      ],
      minutes: [{ id: 'm1', meeting_id: 'x', content: 'line one\nline two\n\n' }],
      audit_log: [{ id: 'a1', action: 'INSERT', new: '{"b":1,"a":[1,2]}' }],
    });

  it('is the same in every cell, and can be done again', async () => {
    await copyToTurso(db, sheet());
    await copyToTurso(db, sheet());
    expect(compare(sheet(), await readTurso(db))).toEqual([]);
    expect(await TursoBackend.findOne('users', 'u2')).toMatchObject({ active: true, row_version: 12 });
  });

  it('names whatever is not the same, without printing what it holds', async () => {
    await copyToTurso(db, sheet());
    const changed = sheet();
    changed.users[0][SCHEMAS.users.indexOf('password_hash')] = 'secret';
    changed.minutes = [];
    const found = compare(changed, await readTurso(db));

    expect(found).toEqual([
      { table: 'users', id: 'u2', what: 'differs in password_hash' },
      { table: 'minutes', id: 'm1', what: 'only in Turso' },
    ]);
    expect(JSON.stringify(found)).not.toContain('secret');
  });

  // After the move this command would replace the lab's work with an old copy.
  it('refuses to erase what was written in Turso since', async () => {
    await copyToTurso(db, sheet());
    await TursoBackend.insert('topics', { title: 'written here' });

    await expect(copyToTurso(db, sheet())).rejects.toThrow(WouldEraseError);
    expect(await TursoBackend.find('topics')).toHaveLength(1);

    await copyToTurso(db, sheet(), { discard: true });
    expect(compare(sheet(), await readTurso(db))).toEqual([]);
  });
});

describe('copying Turso back to the sheet', () => {
  /** As much of a spreadsheet as the copy uses: text in a grid that has an edge. */
  let grid: Record<string, string[][]>;
  let edge: Record<string, number>;
  let sent: number;

  beforeEach(() => {
    grid = Object.fromEntries(TABLES.map((t) => [t, [[...SCHEMAS[t]]]]));
    edge = Object.fromEntries(TABLES.map((t) => [t, 3]));
    sent = 0;
    api.current = {
      spreadsheets: {
        get: async () => ({
          data: {
            sheets: TABLES.map((title, sheetId) => ({
              properties: { sheetId, title, gridProperties: { rowCount: edge[title] } },
            })),
          },
        }),
        values: {
          batchGet: async ({ ranges }: { ranges: string[] }) => ({
            data: {
              valueRanges: ranges.map((range) => {
                const [tab, cells] = range.split('!');
                return { values: cells === '1:1' ? grid[tab].slice(0, 1) : grid[tab] };
              }),
            },
          }),
        },
        batchUpdate: async ({ requestBody }: { requestBody: sheets_v4.Schema$BatchUpdateSpreadsheetRequest }) => {
          sent++;
          for (const { appendDimension: more, updateCells: cells } of requestBody.requests!) {
            if (more) edge[TABLES[more.sheetId!]] += more.length!;
            if (!cells) continue;
            const tab = TABLES[cells.range!.sheetId!];
            if (cells.rows!.length + 1 > edge[tab]) throw new Error(`${tab} is past the edge of the sheet`);
            const rows = cells.rows!.map((row) => row.values!.map((v) => v.userEnteredValue?.stringValue ?? ''));
            grid[tab] = [grid[tab][0], ...rows];
          }
        },
      },
    };
  });

  it('leaves the sheet holding exactly what Turso does', async () => {
    grid.topics.push(['old', ...SCHEMAS.topics.slice(1).map(() => 'x')]);
    for (const title of ['=1+1', '007', 'สวัสดี', 'TRUE']) await TursoBackend.insert('topics', { title });

    await copyToSheet(await readTurso(db));

    expect(compare(await readSheet(), await readTurso(db))).toEqual([]);
    expect(grid.topics.slice(1).map((row) => row[SCHEMAS.topics.indexOf('title')])).toEqual(['=1+1', '007', 'สวัสดี', 'TRUE']);
    // One request is what makes it all or nothing.
    expect(sent).toBe(1);
  });

  it('refuses to erase what was written in the sheet since', async () => {
    grid.audit_log.push(['a1', ...SCHEMAS.audit_log.slice(1).map(() => '')]);
    await expect(copyToSheet(await readTurso(db))).rejects.toThrow(WouldEraseError);
    expect(sent).toBe(0);

    await copyToSheet(await readTurso(db), { discard: true });
    expect(grid.audit_log).toHaveLength(1);
  });

  it('refuses a tab whose columns are not the ones it would write', async () => {
    grid.topics[0].push('added by hand');
    await expect(copyToSheet(await readTurso(db))).rejects.toThrow(/topics tab/);
    expect(sent).toBe(0);
  });
});
