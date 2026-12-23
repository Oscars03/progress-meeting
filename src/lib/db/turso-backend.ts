import type { ResultSet, Transaction } from '@libsql/client';
import { buildAuditRow, fromCells, toCell, toCells } from './cell';
import { ConflictError, NotFoundError } from './errors';
import type { InsertOptions, Repo, UpdateOptions } from './repo';
import {
  SCHEMAS,
  assertHasCommonColumns,
  type AnyRecord,
  type BaseRecord,
  type CellValue,
  type TableName,
} from './schema';
import { getDb, type Statement } from './turso-client';
import { ident, insertStatements } from './turso-schema';

/**
 * `Repo` on Turso, meaning the same thing by every method as the sheet does.
 *
 * What the sheet could only approximate is exact here. Its write queue holds
 * one server instance to one write at a time per table; a write transaction
 * holds all of them to it, so two people pressing the same button on two
 * instances cannot both be first. And a change and its audit row are one
 * transaction rather than one request that is hoped to be.
 *
 * ## Three trips, however much is written
 *
 * The database may be on the other side of the world from the server, and a
 * write transaction is given up after five seconds. So every write is the same
 * three requests: begin and read what is there, send every change at once,
 * commit. Asking about rows one by one would make deleting a long list slow
 * enough to be cut off half way.
 */

type Row = Record<string, CellValue>;

const columnsOf = (tab: TableName) => SCHEMAS[tab].map(ident).join(', ');

/**
 * Rows, oldest first. The columns are named rather than `*` so that code
 * deployed ahead of its migration fails here, saying which column is missing,
 * instead of reading it as empty.
 */
function select(tab: TableName, where = '', args: string[] = []): Statement {
  return { sql: `SELECT ${columnsOf(tab)} FROM ${ident(tab)} ${where} ORDER BY seq`, args };
}

const byIds = (tab: TableName, ids: string[]) =>
  select(tab, 'WHERE id IN (SELECT value FROM json_each(?))', [JSON.stringify(ids)]);

/** The rows holding all of these values, compared as the text they are stored as. */
const matching = (tab: TableName, pairs: [string, CellValue][]) =>
  select(
    tab,
    `WHERE ${pairs.map(([column]) => `${ident(column)} = ?`).join(' AND ')}`,
    pairs.map(([, value]) => toCell(value))
  );

function records(tab: TableName, result: ResultSet): AnyRecord[] {
  return result.rows.map((row) =>
    fromCells(tab, Object.fromEntries(SCHEMAS[tab].map((h) => [h, String(row[h])])))
  );
}

/** What a write decided on, having read what is there. */
type Plan<T> = { send: Statement[]; result: T };

const codeOf = (error: unknown) => String((error as { code?: unknown })?.code ?? '');

const BUSY_TRIES = 6;

/**
 * Read, decide, write: nothing else writes in between.
 *
 * `decide` may run more than once, when somebody else held the database and
 * this has to start again, so it must not do anything but decide.
 */
async function write<T>(
  tab: TableName,
  read: Statement[],
  decide: (found: AnyRecord[][]) => Plan<T>
): Promise<T> {
  assertHasCommonColumns(tab);
  const db = await getDb();

  for (let attempt = 1; ; attempt++) {
    let tx: Transaction | undefined;
    try {
      tx = await db.transaction('write');
      const found = (await tx.batch(read)).map((result) => records(tab, result));
      const { send, result } = decide(found);
      if (send.length > 0) await tx.batch(send);
      await tx.commit();
      return result;
    } catch (error) {
      const code = codeOf(error);
      if (code.startsWith('SQLITE_BUSY') && attempt < BUSY_TRIES) {
        // Uneven waits, or everybody turned away together comes back together.
        await new Promise((resolve) => setTimeout(resolve, attempt * 50 + Math.random() * 100));
        continue;
      }
      // One of the unique indexes in turso-schema.ts.
      if (code.startsWith('SQLITE_CONSTRAINT')) throw new ConflictError(`${tab}: ${(error as Error).message}`);
      throw error;
    } finally {
      // Rolls back whatever was not committed.
      tx?.close();
    }
  }
}

function requireVersion(id: string, expected: number, verb: string): void {
  if (!Number.isInteger(expected) || expected < 1) {
    throw new ConflictError(`row_version read beforehand is required to ${verb} ${id} (got: ${String(expected)})`);
  }
}

function current(tab: TableName, row: AnyRecord | undefined, id: string, expected: number): AnyRecord {
  if (!row) throw new NotFoundError(`No row with id ${id} in table ${tab}`);
  if (row.row_version !== expected) {
    throw new ConflictError(`Row changed by someone else (expected version ${expected}, now ${row.row_version})`);
  }
  return row;
}

/** Write `fields` onto a row just read, and record it. Columns it does not have are ignored. */
function change(tab: TableName, old: AnyRecord, fields: Row, actorId: string): Plan<AnyRecord> {
  const now = new Date().toISOString();
  const before = old as unknown as Row;
  const after: Row = {};
  for (const h of SCHEMAS[tab]) {
    if (h === 'row_version') after[h] = old.row_version + 1;
    else if (h === 'updated_at') after[h] = now;
    else after[h] = h in fields ? fields[h] : before[h];
  }

  const set = SCHEMAS[tab].filter((h) => h === 'row_version' || h === 'updated_at' || h in fields);
  return {
    send: [
      {
        sql: `UPDATE ${ident(tab)} SET ${set.map((h) => `${ident(h)} = ?`).join(', ')} WHERE id = ?`,
        args: [...set.map((h) => (h === 'row_version' ? old.row_version + 1 : toCell(after[h]))), old.id],
      },
      ...insertStatements('audit_log', [buildAuditRow(actorId, tab, old.id, 'UPDATE', before, after, now)]),
    ],
    result: after as unknown as AnyRecord,
  };
}

function remove(tab: TableName, old: AnyRecord, actorId: string): Statement[] {
  return [
    { sql: `DELETE FROM ${ident(tab)} WHERE id = ?`, args: [old.id] },
    ...insertStatements('audit_log', [
      buildAuditRow(actorId, tab, old.id, 'DELETE', old, {}, new Date().toISOString()),
    ]),
  ];
}

const byId = (rows: AnyRecord[]) => new Map(rows.map((row) => [row.id, row]));

export const TursoBackend: Repo = {
  // `fresh` has nothing to skip: every read is one.
  async find<T extends BaseRecord = AnyRecord>(tab: TableName): Promise<T[]> {
    assertHasCommonColumns(tab);
    return records(tab, await (await getDb()).execute(select(tab))) as unknown as T[];
  },

  async findOne<T extends BaseRecord = AnyRecord>(tab: TableName, id: string): Promise<T | null> {
    assertHasCommonColumns(tab);
    const [row] = records(tab, await (await getDb()).execute(byIds(tab, [id])));
    return (row ?? null) as unknown as T | null;
  },

  insert<T extends Record<string, CellValue>>(
    tab: TableName,
    record: T,
    actorId = 'system',
    options?: InsertOptions
  ): Promise<T & BaseRecord> {
    const now = new Date().toISOString();
    const row = {
      ...record,
      id: typeof record.id === 'string' && record.id ? record.id : crypto.randomUUID(),
      created_at: now,
      updated_at: now,
      row_version: 1,
      created_by: actorId,
    } as T & BaseRecord;

    const read = [byIds(tab, [row.id])];
    if (options?.uniqueBy) read.push(matching(tab, Object.entries(options.uniqueBy)));

    return write<T & BaseRecord>(tab, read, ([same, holding = []]) => {
      // Sent before and stored: the answer got lost, not the row.
      if (same.length > 0) return { send: [], result: row };
      if (holding.length > 0) {
        if (options?.onConflict !== 'update') {
          return { send: [], result: holding[0] as unknown as T & BaseRecord };
        }
        return change(tab, holding[0], record, actorId) as unknown as Plan<T & BaseRecord>;
      }
      return {
        send: [
          ...insertStatements(tab, [toCells(tab, row)]),
          ...insertStatements('audit_log', [buildAuditRow(actorId, tab, row.id, 'INSERT', null, row, now)]),
        ],
        result: row,
      };
    });
  },

  async update<T extends BaseRecord = AnyRecord>(
    tab: TableName,
    id: string,
    record: Partial<Record<string, CellValue>>,
    expectedVersion: number,
    actorId = 'system',
    options?: UpdateOptions
  ): Promise<T> {
    requireVersion(id, expectedVersion, 'update');
    // An empty value is not checked: clearing a slot never clashes with the
    // other empty ones.
    const pairs = Object.entries(options?.uniqueBy ?? {}).filter(([, value]) => toCell(value) !== '');
    const read = [byIds(tab, [id])];
    if (pairs.length > 0) read.push(matching(tab, pairs));

    return write(tab, read, ([[row], holding = []]) => {
      const old = current(tab, row, id, expectedVersion);
      if (holding.some((r) => r.id !== id)) {
        throw new ConflictError(
          `Another row in ${tab} already has ${pairs.map(([c, v]) => `${c}=${toCell(v)}`).join(', ')}`
        );
      }
      return change(tab, old, record as Row, actorId) as unknown as Plan<T>;
    });
  },

  async delete(tab: TableName, id: string, expectedVersion: number, actorId = 'system'): Promise<void> {
    requireVersion(id, expectedVersion, 'delete');
    await write(tab, [byIds(tab, [id])], ([[row]]) => ({
      send: remove(tab, current(tab, row, id, expectedVersion), actorId),
      result: undefined,
    }));
  },

  async deleteMany(
    tab: TableName,
    items: { id: string; expectedVersion: number }[],
    actorId = 'system'
  ): Promise<void> {
    if (items.length === 0) return;
    // One is held to more than several are: it must still be there.
    if (items.length === 1) return TursoBackend.delete(tab, items[0].id, items[0].expectedVersion, actorId);

    for (const item of items) requireVersion(item.id, item.expectedVersion, 'delete');
    await write(tab, [byIds(tab, items.map((i) => i.id))], ([rows]) => {
      const there = byId(rows);
      const send: Statement[] = [];
      for (const { id, expectedVersion } of items) {
        if (!there.has(id)) continue; // Already deleted -- skip silently
        send.push(...remove(tab, current(tab, there.get(id), id, expectedVersion), actorId));
        there.delete(id);
      }
      return { send, result: undefined };
    });
  },

  async updateMany<T extends BaseRecord = AnyRecord>(
    tab: TableName,
    items: { id: string; fields: Partial<Record<string, CellValue>>; expectedVersion: number }[],
    actorId = 'system'
  ): Promise<T[]> {
    if (items.length === 0) return [];
    for (const item of items) requireVersion(item.id, item.expectedVersion, 'update');
    return write(tab, [byIds(tab, items.map((i) => i.id))], ([rows]) => {
      const there = byId(rows);
      const send: Statement[] = [];
      const result: T[] = [];
      for (const { id, fields, expectedVersion } of items) {
        const done = change(tab, current(tab, there.get(id), id, expectedVersion), fields as Row, actorId);
        send.push(...done.send);
        result.push(done.result as unknown as T);
        there.set(id, done.result);
      }
      return { send, result };
    });
  },

  async getRawValues(tab: TableName): Promise<string[][]> {
    const { rows } = await (await getDb()).execute(select(tab));
    return [[...SCHEMAS[tab]], ...rows.map((row) => SCHEMAS[tab].map((h) => String(row[h])))];
  },

  // Both exist to spare a backend that allows 60 reads a minute.
  async preloadCache() {},
  clearCache() {},
};
