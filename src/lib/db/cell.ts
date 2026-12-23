import { SCHEMAS, type AnyRecord, type CellValue, type TableName } from './schema';

/**
 * How a value is written down, whichever database holds it.
 *
 * Both backends store the same text: a sheet cell and a Postgres `text` column
 * hold the same characters for the same value. That is what lets the two be
 * compared cell by cell while they run side by side, and what makes moving a
 * row from one to the other a copy rather than a translation.
 */

/**
 * Columns whose text stands for something other than itself.
 *
 * Declared rather than guessed from the text. Guessing meant a member who
 * called themselves TRUE had a boolean for a name, and feedback that was
 * itself a piece of JSON came back as an object -- and either one stopped the
 * page it was shown on from rendering, for everybody.
 */
const BOOLEAN_COLUMNS = new Set(['active', 'overdue_flag']);
const JSON_COLUMNS = new Set([
  'assignee_ids',
  'links',
  'subtasks',
  'mention_ids',
  'payload',
  'calendar_ids',
  'user_ids',
  'permissions',
  'old',
  'new',
  'detail',
]);

/** Serialise one value. Always text, never a formula. */
export function toCell(val: CellValue): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'boolean') return val ? 'TRUE' : 'FALSE';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

/** Read one value back. */
export function fromCell(header: string, raw: string | undefined): CellValue {
  if (raw === undefined || raw === '') {
    return header === 'row_version' ? 0 : '';
  }
  if (header === 'row_version') {
    const n = Number.parseInt(raw, 10);
    return Number.isNaN(n) ? 0 : n;
  }
  if (BOOLEAN_COLUMNS.has(header)) {
    if (raw === 'TRUE') return true;
    if (raw === 'FALSE') return false;
  }
  if (JSON_COLUMNS.has(header) && (raw.startsWith('{') || raw.startsWith('['))) {
    try {
      return JSON.parse(raw) as CellValue;
    } catch {
      return raw;
    }
  }
  return raw;
}

/** One audit_log row, in SCHEMAS order. */
export function buildAuditRow(
  actorId: string,
  entity: string,
  entityId: string,
  action: string,
  oldVal: unknown,
  newVal: unknown,
  now: string
): string[] {
  const al: Record<string, CellValue> = {
    id: crypto.randomUUID(),
    actor_id: actorId,
    entity,
    entity_id: entityId,
    action,
    old: oldVal ? JSON.stringify(oldVal) : '',
    new: newVal ? JSON.stringify(newVal) : '',
    at: now,
    created_at: now,
    updated_at: now,
    row_version: 1,
    created_by: actorId,
  };
  return SCHEMAS.audit_log.map((h) => toCell(al[h]));
}

/** A row of a table as text, in SCHEMAS order. */
export function toCells(tabName: TableName, record: Record<string, CellValue>): string[] {
  return SCHEMAS[tabName].map((h) => toCell(record[h]));
}

/** The other way: the text of one row, by column name, into a record. */
export function fromCells(tabName: TableName, row: Record<string, string>): AnyRecord {
  const out: Record<string, CellValue> = {};
  for (const h of SCHEMAS[tabName]) out[h] = fromCell(h, row[h]);
  return out as AnyRecord;
}
