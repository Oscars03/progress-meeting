import { SCHEMAS, type TableName } from './schema';
import type { Queryable } from './pg-client';

/**
 * The Postgres tables, worked out from SCHEMAS so there is one list of columns
 * and not two to keep in step.
 *
 * Every column is text holding what the sheet cell held (see cell.ts), apart
 * from `row_version`. `seq` is the order rows were added in: a sheet has one
 * and the app has come to rely on it, while a database table has none unless
 * asked.
 *
 * ponytail: dates and numbers stay text too. Give a column its own type, with
 * ALTER TABLE ... USING, when a query wants to sort or add it up in SQL.
 */

export const TABLES = Object.keys(SCHEMAS) as TableName[];

/**
 * Pairs that may exist only once, whatever writes them.
 *
 * Writes already check this under a lock (pg-backend.ts); these are for
 * anything that does not go through there, such as a hand edit. A clip's week
 * is left out on purpose: swapping two clips has both in one week for a moment.
 */
const UNIQUE: Partial<Record<TableName, string>> = {
  users: 'lower("email")',
  week_leads: '"week_key"',
  minutes: '"meeting_id"',
  availability_votes: '"slot_id", "user_id"',
  task_updates: '"task_id", "week_key"',
};

/** Quoted, because `new`, `old`, `key` and `at` are columns here and words in SQL. */
export function ident(name: string): string {
  return `"${name}"`;
}

function columnType(column: string): string {
  if (column === 'id') return 'text PRIMARY KEY';
  if (column === 'row_version') return 'integer NOT NULL DEFAULT 1';
  return `text NOT NULL DEFAULT ''`;
}

/**
 * Create what is missing. Safe to run again: like the sheet's migration it
 * only ever adds, so a column taken out of SCHEMAS stays where it is.
 */
export async function applyPgSchema(db: Queryable): Promise<void> {
  for (const table of TABLES) {
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${ident(table)} (seq bigint GENERATED ALWAYS AS IDENTITY, id ${columnType('id')})`
    );
    const columns = SCHEMAS[table].filter((c) => c !== 'id');
    await db.query(
      `ALTER TABLE ${ident(table)} ${columns
        .map((c) => `ADD COLUMN IF NOT EXISTS ${ident(c)} ${columnType(c)}`)
        .join(', ')}`
    );
    const unique = UNIQUE[table];
    if (unique) {
      await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS ${ident(`${table}_once`)} ON ${ident(table)} (${unique})`);
    }
  }
}

/** Add rows given as text in SCHEMAS order, keeping the order they came in. */
export async function insertCells(db: Queryable, table: TableName, rows: string[][]): Promise<void> {
  if (rows.length === 0) return;
  const columns = SCHEMAS[table];
  // One array per column rather than one parameter per cell: a statement may
  // carry 65,535 parameters, which a full copy of audit_log would pass.
  const arrays = columns.map((c, i) => `$${i + 1}::${c === 'row_version' ? 'integer' : 'text'}[]`);
  const names = columns.map(ident).join(', ');
  await db.query(
    `INSERT INTO ${ident(table)} (${names})
     SELECT ${names} FROM unnest(${arrays.join(', ')}) WITH ORDINALITY AS given(${names}, "ord") ORDER BY "ord"`,
    columns.map((c, i) =>
      rows.map((row) => (c === 'row_version' ? Number.parseInt(row[i], 10) || 1 : (row[i] ?? '')))
    )
  );
}
