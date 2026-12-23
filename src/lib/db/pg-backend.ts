import { buildAuditRow, fromCells, toCell, toCells } from './cell';
import { ConflictError, NotFoundError } from './errors';
import { getDb, type Queryable } from './pg-client';
import { ident, insertCells } from './pg-schema';
import type { InsertOptions, Repo, UpdateOptions } from './repo';
import {
  SCHEMAS,
  assertHasCommonColumns,
  type AnyRecord,
  type BaseRecord,
  type CellValue,
  type TableName,
} from './schema';

/**
 * `Repo` on Postgres, meaning the same thing by every method as the sheet does.
 *
 * What the sheet could only approximate is exact here. Its write queue holds
 * one server instance to one write at a time per table; the lock taken in
 * `write` holds all of them to it, so two people pressing the same button on
 * two instances cannot both be first. And a change and its audit row are one
 * transaction rather than one request that is hoped to be.
 */

type Row = Record<string, CellValue>;

const columnsOf = (tab: TableName) => SCHEMAS[tab].map(ident).join(', ');

/**
 * Rows, oldest first. The columns are named rather than `*` so that code
 * deployed ahead of its migration fails here, saying which column is missing,
 * instead of reading it as empty.
 */
async function select(db: Queryable, tab: TableName, where = '', params: unknown[] = []): Promise<AnyRecord[]> {
  const { rows } = await db.query(`SELECT ${columnsOf(tab)} FROM ${ident(tab)} ${where} ORDER BY seq`, params);
  return rows.map((row) => fromCells(tab, { ...(row as Record<string, string>), row_version: String(row.row_version) }));
}

/** The rows holding all of these values, compared as the text they are stored as. */
function selectMatching(db: Queryable, tab: TableName, pairs: [string, CellValue][]): Promise<AnyRecord[]> {
  const where = pairs.map(([column], i) => `${ident(column)} = $${i + 1}`).join(' AND ');
  return select(db, tab, `WHERE ${where}`, pairs.map(([, value]) => toCell(value)));
}

/** One write to one table, alone: nothing else writes to it until this is done. */
async function write<T>(tab: TableName, work: (tx: Queryable) => Promise<T>): Promise<T> {
  assertHasCommonColumns(tab);
  const db = await getDb();
  try {
    return await db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tab]);
      return work(tx);
    });
  } catch (error) {
    // 23505: one of the unique indexes in pg-schema.ts.
    if ((error as { code?: unknown })?.code === '23505') {
      throw new ConflictError(`${tab}: ${(error as Error).message}`);
    }
    throw error;
  }
}

function requireVersion(id: string, expected: number, verb: string): void {
  if (!Number.isInteger(expected) || expected < 1) {
    throw new ConflictError(`row_version read beforehand is required to ${verb} ${id} (got: ${String(expected)})`);
  }
}

function sameVersion(row: AnyRecord, expected: number): void {
  if (row.row_version !== expected) {
    throw new ConflictError(`Row changed by someone else (expected version ${expected}, now ${row.row_version})`);
  }
}

/** Write `fields` onto a row just read, and record it. Columns it does not have are ignored. */
async function change(tx: Queryable, tab: TableName, old: AnyRecord, fields: Row, actorId: string): Promise<Row> {
  const now = new Date().toISOString();
  const before = old as unknown as Row;
  const after: Row = {};
  for (const h of SCHEMAS[tab]) {
    if (h === 'row_version') after[h] = old.row_version + 1;
    else if (h === 'updated_at') after[h] = now;
    else after[h] = h in fields ? fields[h] : before[h];
  }

  const set = SCHEMAS[tab].filter((h) => h === 'row_version' || h === 'updated_at' || h in fields);
  await tx.query(
    `UPDATE ${ident(tab)} SET ${set.map((h, i) => `${ident(h)} = $${i + 2}`).join(', ')} WHERE id = $1`,
    [old.id, ...set.map((h) => (h === 'row_version' ? after[h] : toCell(after[h])))]
  );
  await insertCells(tx, 'audit_log', [buildAuditRow(actorId, tab, old.id, 'UPDATE', before, after, now)]);
  return after;
}

async function remove(tx: Queryable, tab: TableName, old: AnyRecord, actorId: string): Promise<void> {
  await tx.query(`DELETE FROM ${ident(tab)} WHERE id = $1`, [old.id]);
  await insertCells(tx, 'audit_log', [
    buildAuditRow(actorId, tab, old.id, 'DELETE', old, {}, new Date().toISOString()),
  ]);
}

async function findById(db: Queryable, tab: TableName, id: string): Promise<AnyRecord | undefined> {
  return (await selectMatching(db, tab, [['id', id]]))[0];
}

export const PgBackend: Repo = {
  // `fresh` has nothing to skip: every read is one.
  async find<T extends BaseRecord = AnyRecord>(tab: TableName): Promise<T[]> {
    assertHasCommonColumns(tab);
    return (await select(await getDb(), tab)) as unknown as T[];
  },

  async findOne<T extends BaseRecord = AnyRecord>(tab: TableName, id: string): Promise<T | null> {
    assertHasCommonColumns(tab);
    return ((await findById(await getDb(), tab, id)) ?? null) as T | null;
  },

  insert<T extends Record<string, CellValue>>(
    tab: TableName,
    record: T,
    actorId = 'system',
    options?: InsertOptions
  ): Promise<T & BaseRecord> {
    return write(tab, async (tx) => {
      const now = new Date().toISOString();
      const row = {
        ...record,
        id: typeof record.id === 'string' && record.id ? record.id : crypto.randomUUID(),
        created_at: now,
        updated_at: now,
        row_version: 1,
        created_by: actorId,
      } as T & BaseRecord;

      if (await findById(tx, tab, row.id)) return row;

      if (options?.uniqueBy) {
        const [held] = await selectMatching(tx, tab, Object.entries(options.uniqueBy));
        if (held) {
          if (options.onConflict !== 'update') return held as unknown as T & BaseRecord;
          return (await change(tx, tab, held, record, actorId)) as T & BaseRecord;
        }
      }

      await insertCells(tx, tab, [toCells(tab, row)]);
      await insertCells(tx, 'audit_log', [buildAuditRow(actorId, tab, row.id, 'INSERT', null, row, now)]);
      return row;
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
    return write(tab, async (tx) => {
      const old = await findById(tx, tab, id);
      if (!old) throw new NotFoundError(`No row with id ${id} in table ${tab}`);
      sameVersion(old, expectedVersion);

      // An empty value is not checked: clearing a slot never clashes with
      // the other empty ones.
      const pairs = Object.entries(options?.uniqueBy ?? {}).filter(([, value]) => toCell(value) !== '');
      if (pairs.length > 0 && (await selectMatching(tx, tab, pairs)).some((r) => r.id !== id)) {
        throw new ConflictError(
          `Another row in ${tab} already has ${pairs.map(([c, v]) => `${c}=${toCell(v)}`).join(', ')}`
        );
      }

      return (await change(tx, tab, old, record as Row, actorId)) as unknown as T;
    });
  },

  async delete(tab: TableName, id: string, expectedVersion: number, actorId = 'system'): Promise<void> {
    requireVersion(id, expectedVersion, 'delete');
    await write(tab, async (tx) => {
      const old = await findById(tx, tab, id);
      if (!old) throw new NotFoundError(`No row with id ${id} in table ${tab}`);
      sameVersion(old, expectedVersion);
      await remove(tx, tab, old, actorId);
    });
  },

  async deleteMany(
    tab: TableName,
    items: { id: string; expectedVersion: number }[],
    actorId = 'system'
  ): Promise<void> {
    if (items.length === 0) return;
    // One is held to more than several are: it must still be there.
    if (items.length === 1) return PgBackend.delete(tab, items[0].id, items[0].expectedVersion, actorId);

    for (const item of items) requireVersion(item.id, item.expectedVersion, 'delete');
    await write(tab, async (tx) => {
      for (const item of items) {
        const old = await findById(tx, tab, item.id);
        if (!old) continue; // Already deleted -- skip silently
        sameVersion(old, item.expectedVersion);
        await remove(tx, tab, old, actorId);
      }
    });
  },

  async updateMany<T extends BaseRecord = AnyRecord>(
    tab: TableName,
    items: { id: string; fields: Partial<Record<string, CellValue>>; expectedVersion: number }[],
    actorId = 'system'
  ): Promise<T[]> {
    if (items.length === 0) return [];
    for (const item of items) requireVersion(item.id, item.expectedVersion, 'update');
    return write(tab, async (tx) => {
      const done: T[] = [];
      for (const item of items) {
        const old = await findById(tx, tab, item.id);
        if (!old) throw new NotFoundError(`No row with id ${item.id} in table ${tab}`);
        sameVersion(old, item.expectedVersion);
        done.push((await change(tx, tab, old, item.fields as Row, actorId)) as unknown as T);
      }
      return done;
    });
  },

  async getRawValues(tab: TableName): Promise<string[][]> {
    const { rows } = await (await getDb()).query(`SELECT ${columnsOf(tab)} FROM ${ident(tab)} ORDER BY seq`);
    return [[...SCHEMAS[tab]], ...rows.map((row) => SCHEMAS[tab].map((h) => String(row[h])))];
  },

  // Both exist to hide a backend that takes 400 ms to answer.
  async preloadCache() {},
  clearCache() {},
};
