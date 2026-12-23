import type { Client } from '@libsql/client';
import { SCHEMAS, type TableName } from './schema';
import type { Statement } from './turso-client';

/**
 * The Turso tables, worked out from SCHEMAS so there is one list of columns and
 * not two to keep in step.
 *
 * Every column is text holding what the sheet cell held (see cell.ts), apart
 * from `row_version`. `seq` is the order rows were added in: a sheet has one
 * and the app has come to rely on it, while a database table has none unless
 * asked.
 *
 * ponytail: dates and numbers stay text too. Use CAST or date() in the query
 * when one wants to sort or add them up in SQL.
 */

export const TABLES = Object.keys(SCHEMAS) as TableName[];

/** What may exist only once, whatever writes it. */
const UNIQUE: Partial<Record<TableName, string>> = {
  // Writes already check this inside their transaction (turso-backend.ts);
  // these are for anything that does not go through there, such as a hand
  // edit. A clip's week is left out on purpose: swapping two clips has both in
  // one week for a moment.
  users: 'lower([email])',
  week_leads: '[week_key]',
  minutes: '[meeting_id]',
  availability_votes: '[slot_id], [user_id]',
  task_updates: '[task_id], [week_key]',
};

/**
 * Brackets, never double quotes. SQLite takes a double-quoted name it does not
 * know for a piece of text, so code deployed ahead of its migration would read
 * the column's own name out of every row instead of being told it is missing.
 */
export function ident(name: string): string {
  return `[${name}]`;
}

function columnType(column: string): string {
  if (column === 'id') return 'TEXT NOT NULL UNIQUE';
  if (column === 'row_version') return 'INTEGER NOT NULL DEFAULT 1';
  return `TEXT NOT NULL DEFAULT ''`;
}

/**
 * Create what is missing. Safe to run again: like the sheet's migration it
 * only ever adds, so a column taken out of SCHEMAS stays where it is.
 */
export async function applyTursoSchema(db: Client): Promise<void> {
  await db.batch(
    TABLES.map(
      (t) =>
        `CREATE TABLE IF NOT EXISTS ${ident(t)} (seq INTEGER PRIMARY KEY, ${SCHEMAS[t]
          .map((c) => `${ident(c)} ${columnType(c)}`)
          .join(', ')})`
    ),
    'write'
  );

  const present = await db.batch(
    TABLES.map((t) => ({ sql: 'SELECT name FROM pragma_table_info(?)', args: [t] })),
    'read'
  );
  const add = TABLES.flatMap((t, i) => {
    const have = new Set(present[i].rows.map((row) => String(row.name)));
    return SCHEMAS[t]
      .filter((c) => !have.has(c))
      .map((c) => `ALTER TABLE ${ident(t)} ADD COLUMN ${ident(c)} ${columnType(c)}`);
  });
  const unique = Object.entries(UNIQUE).map(
    ([t, columns]) => `CREATE UNIQUE INDEX IF NOT EXISTS ${ident(`${t}_once`)} ON ${ident(t)} (${columns})`
  );
  await db.batch([...add, ...unique], 'write');
}

/** How many rows one statement carries, to keep any one of them a modest size. */
const ROWS_PER_INSERT = 200;

/** Add rows given as text in SCHEMAS order, keeping the order they came in. */
export function insertStatements(table: TableName, rows: string[][]): Statement[] {
  const columns = SCHEMAS[table];
  const values = columns.map((c, i) => (c === 'row_version' ? `CAST(value ->> ${i} AS INTEGER)` : `value ->> ${i}`));
  const sql = `INSERT INTO ${ident(table)} (${columns.map(ident).join(', ')})
    SELECT ${values.join(', ')} FROM json_each(?) ORDER BY key`;

  const out: Statement[] = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    // The rows travel as one piece of JSON. A parameter for each cell would
    // pass the number a statement may have.
    const part = rows.slice(i, i + ROWS_PER_INSERT).map((row) => columns.map((_, n) => row[n] ?? ''));
    out.push({ sql, args: [JSON.stringify(part)] });
  }
  return out;
}
