import { UserError } from '../user-error';

/**
 * Which database this process works against.
 *
 * The Google Sheet unless DB_BACKEND says `postgres`, so a deployment that has
 * never heard of the variable carries on exactly as before. Unsetting it goes
 * back to the sheet as it was left: what was written to Postgres in between
 * stays in Postgres. Anything else is refused rather than taken for the default: a
 * typo here would quietly write to the database people have stopped looking at.
 */
export function usesPostgres(): boolean {
  const backend = process.env.DB_BACKEND?.trim().toLowerCase() || 'sheets';
  if (backend !== 'sheets' && backend !== 'postgres') {
    throw new Error(`DB_BACKEND must be "sheets" or "postgres", not "${backend}"`);
  }
  return backend === 'postgres';
}

/** The sheet, for an admin to open. Null once it is not where the data is. */
export function sourceSheetUrl(): string | null {
  if (usesPostgres()) return null;
  return `https://docs.google.com/spreadsheets/d/${process.env.SPREADSHEET_ID}/edit`;
}

/**
 * For the few things that only make sense for the sheet: writing its header
 * rows, seeding demo accounts, wiping it. Run against the sheet while the app
 * is on Postgres they would act on a copy nobody is looking at.
 */
export function requireSheetsBackend(): void {
  if (usesPostgres()) throw new UserError('settings.sheetOnly');
}
