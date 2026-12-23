import type { Client } from '@libsql/client';
import { SCHEMAS, type TableName } from './schema';
import { getSheetsApi, getSpreadsheetId } from './sheet-client';
import { TABLES, applyTursoSchema, ident, insertStatements } from './turso-schema';

/**
 * Copying the sheet into Turso, and proving the copy.
 *
 * While the two run side by side the sheet is the real one and Turso is thrown
 * away and filled again each time. That is simpler than writing to both and
 * cannot drift: there is no second write to fail. The whole database is a
 * couple of megabytes, so a full copy takes seconds.
 */

/** Every table as text, rows in sheet order and cells in SCHEMAS order. */
export type Snapshot = Record<TableName, string[][]>;

export async function readSheet(): Promise<Snapshot> {
  const sheets = await getSheetsApi();
  // One request for everything, so the tables are as they were at one moment.
  const res = await sheets.spreadsheets.values.batchGet({
    spreadsheetId: getSpreadsheetId(),
    ranges: TABLES.map((t) => `${t}!A:ZZ`),
  });

  const out = {} as Snapshot;
  TABLES.forEach((table, i) => {
    const [header = [], ...rows] = (res.data.valueRanges?.[i]?.values ?? []) as string[][];
    const absent = SCHEMAS[table].filter((c) => !header.includes(c));
    if (absent.length > 0) throw new Error(`The sheet's ${table} tab has no ${absent.join(', ')}`);
    const at = SCHEMAS[table].map((c) => header.indexOf(c));
    // A row with no id is a blank line somebody left; the app cannot reach it.
    out[table] = rows.map((row) => at.map((n) => String(row[n] ?? ''))).filter((row) => row[0] !== '');
  });
  return out;
}

export async function readTurso(db: Client): Promise<Snapshot> {
  const results = await db.batch(
    TABLES.map((t) => `SELECT ${SCHEMAS[t].map(ident).join(', ')} FROM ${ident(t)} ORDER BY seq`),
    'read'
  );
  const out = {} as Snapshot;
  TABLES.forEach((table, i) => {
    out[table] = results[i].rows.map((row) => SCHEMAS[table].map((c) => String(row[c])));
  });
  return out;
}

/** Raised when a copy would erase work that exists only in Turso. */
export class WouldEraseError extends Error {
  constructor(readonly count: number) {
    super(`${count} change(s) were made in Turso and are not in the sheet`);
    this.name = 'WouldEraseError';
  }
}

/**
 * Replace what Turso holds with `sheet`. All of it or none of it.
 *
 * Refuses if anything was written in Turso since the last copy, unless told to
 * throw it away. During testing that is a tester's scribbles; after the move
 * it is the lab's work, and this command, run by habit, would erase it. Every
 * change leaves an audit row, so an audit row the sheet does not have is a
 * change the sheet does not have.
 */
export async function copyToTurso(db: Client, sheet: Snapshot, options: { discard?: boolean } = {}): Promise<void> {
  await applyTursoSchema(db);

  const known = new Set(sheet.audit_log.map((row) => row[0]));
  const { rows } = await db.execute('SELECT id FROM audit_log');
  const only = rows.filter((row) => !known.has(String(row.id))).length;
  if (only > 0 && !options.discard) throw new WouldEraseError(only);

  // One batch, which is one transaction and one request.
  await db.batch(
    TABLES.flatMap((t) => [{ sql: `DELETE FROM ${ident(t)}`, args: [] }, ...insertStatements(t, sheet[t])]),
    'write'
  );
}

export type Difference = { table: TableName; id: string; what: string };

/** Every difference between the two, cell by cell. Empty means they are the same. */
export function compare(sheet: Snapshot, turso: Snapshot): Difference[] {
  const out: Difference[] = [];
  for (const table of TABLES) {
    const there = new Map(turso[table].map((row) => [row[0], row]));
    const here = new Set(sheet[table].map((row) => row[0]));

    for (const row of sheet[table]) {
      const copy = there.get(row[0]);
      if (!copy) {
        out.push({ table, id: row[0], what: 'only in the sheet' });
        continue;
      }
      // Names only: this is printed, and a cell may be a password hash.
      const columns = SCHEMAS[table].filter((_, i) => row[i] !== copy[i]);
      if (columns.length > 0) out.push({ table, id: row[0], what: `differs in ${columns.join(', ')}` });
    }
    for (const id of there.keys()) if (!here.has(id)) out.push({ table, id, what: 'only in Turso' });

    // A list the app shows in the order it was written must stay in it.
    const same = sheet[table].length === turso[table].length;
    if (same && sheet[table].some((row, i) => row[0] !== turso[table][i][0])) {
      out.push({ table, id: '', what: 'rows are in a different order' });
    }
  }
  return out;
}
