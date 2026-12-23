/**
 * The Postgres backend, against a real Postgres (PGlite, in this process).
 *
 * What is pinned here is that it means the same as the sheet: the same rows
 * back, the same refusals, the same audit trail. The app cannot tell which one
 * it is talking to, so a difference would only show as something going wrong.
 *
 * PGlite has one connection, so what two servers do at the same moment cannot
 * be shown here. The lock that settles it is in pg-backend.ts.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { ConflictError, NotFoundError } from '../lib/db/errors';
import { PgBackend } from '../lib/db/pg-backend';
import { setDb, type Db } from '../lib/db/pg-client';
import { TABLES, applyPgSchema, ident, insertCells } from '../lib/db/pg-schema';
import { WouldEraseError, compare, copyToPg, readPg, type Snapshot } from '../lib/db/pg-sync';
import { SCHEMAS, type TableName } from '../lib/db/schema';
import { trimAppLog } from '../lib/app-log-retention';
import { toLogRow } from '../lib/app-log';

let lite: PGlite;
let db: Db;

beforeAll(async () => {
  lite = await PGlite.create();
  db = {
    query: (text, params) => lite.query(text, params as unknown[]),
    transaction: (work) =>
      lite.transaction((tx) => work({ query: (text, params) => tx.query(text, params as unknown[]) })) as never,
  };
  setDb(db);
  await applyPgSchema(db);
}, 60_000);

afterAll(async () => {
  setDb(null);
  await lite.close();
});

beforeEach(async () => {
  await db.query(`TRUNCATE ${TABLES.map(ident).join(', ')} RESTART IDENTITY`);
});

const audit = async () => (await PgBackend.find('audit_log')) as unknown as Record<string, unknown>[];

describe('a row', () => {
  it('comes back as the sheet would give it', async () => {
    const made = await PgBackend.insert(
      'tasks',
      { title: 'เขียนบทที่ 2', assignee_ids: ['u1', 'u2'], overdue_flag: false, progress_pct: 40 },
      'u1'
    );
    const [row] = await PgBackend.find('tasks');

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
    await PgBackend.insert('users', { name: 'TRUE', email: 'a@x', active: true });
    await PgBackend.insert('feedback', { body: '{"error":"x"}' });

    expect((await PgBackend.find('users'))[0]).toMatchObject({ name: 'TRUE', active: true });
    expect((await PgBackend.find('feedback'))[0]).toMatchObject({ body: '{"error":"x"}' });
  });

  it('keeps the order it was added in, whatever happens to it after', async () => {
    const a = await PgBackend.insert('topics', { title: 'a' });
    await PgBackend.insert('topics', { title: 'b' });
    await PgBackend.insert('topics', { title: 'c' });
    await PgBackend.update('topics', a.id, { title: 'a2' }, 1);

    expect((await PgBackend.find('topics')).map((r) => (r as never as { title: string }).title)).toEqual(['a2', 'b', 'c']);
  });

  it('is null when there is none', async () => {
    expect(await PgBackend.findOne('users', 'nobody')).toBeNull();
  });
});

describe('writing', () => {
  it('moves the version on, and records what changed and who did it', async () => {
    const row = await PgBackend.insert('topics', { title: 'a', details: 'kept' }, 'u1');
    const after = await PgBackend.update('topics', row.id, { title: 'b', no_such_column: 'x' }, 1, 'u2');

    expect(after).toMatchObject({ title: 'b', details: 'kept', row_version: 2 });
    expect(await PgBackend.findOne('topics', row.id)).toMatchObject({ title: 'b', details: 'kept', row_version: 2 });

    const [insert, update] = await audit();
    expect(insert).toMatchObject({ action: 'INSERT', entity: 'topics', entity_id: row.id, actor_id: 'u1' });
    expect(update).toMatchObject({ action: 'UPDATE', entity: 'topics', entity_id: row.id, actor_id: 'u2' });
    expect(update.old).toMatchObject({ title: 'a', row_version: 1 });
    expect(update.new).toMatchObject({ title: 'b', row_version: 2 });
  });

  it('refuses a version that is not the current one, and writes nothing', async () => {
    const row = await PgBackend.insert('topics', { title: 'a' });
    await PgBackend.update('topics', row.id, { title: 'b' }, 1);
    const before = (await audit()).length;

    await expect(PgBackend.update('topics', row.id, { title: 'c' }, 1)).rejects.toThrow(ConflictError);
    await expect(PgBackend.delete('topics', row.id, 1)).rejects.toThrow(ConflictError);
    for (const none of [0, Number.NaN, undefined as unknown as number]) {
      await expect(PgBackend.update('topics', row.id, { title: 'c' }, none)).rejects.toThrow(ConflictError);
    }

    expect(await PgBackend.findOne('topics', row.id)).toMatchObject({ title: 'b' });
    expect(await audit()).toHaveLength(before);
  });

  it('says so when the row is not there', async () => {
    await expect(PgBackend.update('topics', 'gone', { title: 'c' }, 1)).rejects.toThrow(NotFoundError);
    await expect(PgBackend.delete('topics', 'gone', 1)).rejects.toThrow(NotFoundError);
  });

  it('keeps the whole of a deleted row in the audit log', async () => {
    const row = await PgBackend.insert('topics', { title: 'a', details: 'long' });
    await PgBackend.delete('topics', row.id, 1, 'u9');

    expect(await PgBackend.find('topics')).toHaveLength(0);
    const last = (await audit()).at(-1)!;
    expect(last).toMatchObject({ action: 'DELETE', entity_id: row.id, actor_id: 'u9' });
    expect(last.old).toMatchObject({ title: 'a', details: 'long' });
  });

  it('does several or none', async () => {
    const a = await PgBackend.insert('topics', { title: 'a' });
    const b = await PgBackend.insert('topics', { title: 'b' });
    const before = (await audit()).length;

    await expect(
      PgBackend.updateMany('topics', [
        { id: a.id, fields: { title: 'A' }, expectedVersion: 1 },
        { id: b.id, fields: { title: 'B' }, expectedVersion: 7 },
      ])
    ).rejects.toThrow(ConflictError);
    await expect(
      PgBackend.deleteMany('topics', [
        { id: a.id, expectedVersion: 1 },
        { id: b.id, expectedVersion: 7 },
      ])
    ).rejects.toThrow(ConflictError);
    expect((await PgBackend.find('topics')).map((r) => r.row_version)).toEqual([1, 1]);
    expect(await audit()).toHaveLength(before);

    // One already gone is skipped, as on the sheet.
    await PgBackend.deleteMany('topics', [
      { id: a.id, expectedVersion: 1 },
      { id: 'gone', expectedVersion: 1 },
    ]);
    expect(await PgBackend.find('topics')).toHaveLength(1);
  });

  it('lets two rows trade a value that has to stay unique', async () => {
    const a = await PgBackend.insert('clips', { week_key: '2026-W50' });
    const b = await PgBackend.insert('clips', { week_key: '2026-W51' });
    await PgBackend.updateMany('clips', [
      { id: a.id, fields: { week_key: '2026-W51' }, expectedVersion: 1 },
      { id: b.id, fields: { week_key: '2026-W50' }, expectedVersion: 1 },
    ]);
    expect(await PgBackend.findOne('clips', a.id)).toMatchObject({ week_key: '2026-W51' });
  });
});

describe('something there may only be one of', () => {
  const vote = { slot_id: 's1', user_id: 'u1' };

  it('keeps the first by default, and writes nothing', async () => {
    const first = await PgBackend.insert('availability_votes', { ...vote, choice: 'yes' }, 'u1', { uniqueBy: vote });
    const second = await PgBackend.insert('availability_votes', { ...vote, choice: 'no' }, 'u1', { uniqueBy: vote });

    expect(second).toMatchObject({ id: first.id, choice: 'yes' });
    expect(await audit()).toHaveLength(1);
  });

  it('writes onto the first when asked to', async () => {
    const first = await PgBackend.insert('availability_votes', { ...vote, choice: 'yes' }, 'u1', { uniqueBy: vote });
    const second = await PgBackend.insert('availability_votes', { ...vote, choice: 'no' }, 'u1', {
      uniqueBy: vote,
      onConflict: 'update',
    });

    expect(second).toMatchObject({ id: first.id, choice: 'no', row_version: 2 });
    expect(await PgBackend.find('availability_votes')).toHaveLength(1);
    expect((await audit()).at(-1)).toMatchObject({ action: 'UPDATE' });
  });

  it('refuses moving a row onto a value another holds, but not onto an empty one', async () => {
    await PgBackend.insert('clips', { week_key: '2026-W50' });
    await PgBackend.insert('clips', { week_key: '' });
    const c = await PgBackend.insert('clips', { week_key: '2026-W52' });
    const move = (week: string, v: number) =>
      PgBackend.update('clips', c.id, { week_key: week }, v, 'u1', { uniqueBy: { week_key: week } });

    await expect(move('2026-W50', 1)).rejects.toThrow(ConflictError);
    await expect(move('2026-W52', 1)).resolves.toMatchObject({ row_version: 2 });
    await expect(move('', 2)).resolves.toMatchObject({ week_key: '' });
  });

  it('is refused by the table itself where the caller forgot to ask', async () => {
    await PgBackend.insert('users', { name: 'a', email: 'A@x.com' });
    await expect(PgBackend.insert('users', { name: 'b', email: 'a@x.com' })).rejects.toThrow(ConflictError);
  });

  it('does not add a row twice when the same one is sent again', async () => {
    await PgBackend.insert('meetings', { id: 'm1', title: 'x' });
    await PgBackend.insert('meetings', { id: 'm1', title: 'x' });
    expect(await PgBackend.find('meetings')).toHaveLength(1);
  });
});

describe('the app log', () => {
  it('drops each level at its own age', async () => {
    const now = Date.parse('2026-12-23T00:00:00.000Z');
    const row = (level: 'info' | 'warn' | 'error', daysAgo: number) =>
      toLogRow({ level, event: `${level}-${daysAgo}` }, new Date(now - daysAgo * 864e5));
    await insertCells(db, 'app_log', [row('info', 31), row('info', 29), row('error', 31), row('error', 181), row('warn', 179)]);

    process.env.DB_BACKEND = 'postgres';
    try {
      expect(await trimAppLog(now)).toEqual({ deleted: 2, kept: 3 });
    } finally {
      delete process.env.DB_BACKEND;
    }
    const left = (await PgBackend.find('app_log')) as unknown as { event: string }[];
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
    await copyToPg(db, sheet());
    await copyToPg(db, sheet());
    expect(compare(sheet(), await readPg(db))).toEqual([]);
    expect(await PgBackend.findOne('users', 'u2')).toMatchObject({ active: true, row_version: 12 });
  });

  it('names whatever is not the same, without printing what it holds', async () => {
    await copyToPg(db, sheet());
    const changed = sheet();
    changed.users[0][SCHEMAS.users.indexOf('password_hash')] = 'secret';
    changed.minutes = [];
    const found = compare(changed, await readPg(db));

    expect(found).toEqual([
      { table: 'users', id: 'u2', what: 'differs in password_hash' },
      { table: 'minutes', id: 'm1', what: 'only in Postgres' },
    ]);
    expect(JSON.stringify(found)).not.toContain('secret');
  });

  // After the move this command would replace the lab's work with an old copy.
  it('refuses to erase what was written in Postgres since', async () => {
    await copyToPg(db, sheet());
    await PgBackend.insert('topics', { title: 'written here' });

    await expect(copyToPg(db, sheet())).rejects.toThrow(WouldEraseError);
    expect(await PgBackend.find('topics')).toHaveLength(1);

    await copyToPg(db, sheet(), { discard: true });
    expect(compare(sheet(), await readPg(db))).toEqual([]);
  });
});
