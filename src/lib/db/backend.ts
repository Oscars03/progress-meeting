import { UserError } from '../user-error';

/**
 * Which database this process works against.
 *
 * The Google Sheet unless DB_BACKEND says `turso`, so a deployment that has
 * never heard of the variable carries on exactly as before. Unsetting it goes
 * back to the sheet as it was left: what was written to Turso in between stays
 * in Turso. Anything else is refused rather than taken for the default: a typo
 * here would quietly write to the database people have stopped looking at.
 */
export function usesTurso(): boolean {
  const backend = process.env.DB_BACKEND?.trim().toLowerCase() || 'sheets';
  if (backend !== 'sheets' && backend !== 'turso') {
    throw new Error(`DB_BACKEND must be "sheets" or "turso", not "${backend}"`);
  }
  return backend === 'turso';
}

/** The sheet, for an admin to open. Null once it is not where the data is. */
export function sourceSheetUrl(): string | null {
  if (usesTurso()) return null;
  return `https://docs.google.com/spreadsheets/d/${process.env.SPREADSHEET_ID}/edit`;
}

/**
 * For the few things that only make sense for the sheet: writing its header
 * rows, seeding demo accounts, wiping it. Run against the sheet while the app
 * is on Turso they would act on a copy nobody is looking at.
 */
export function requireSheetsBackend(): void {
  if (usesTurso()) throw new UserError('settings.sheetOnly');
}
