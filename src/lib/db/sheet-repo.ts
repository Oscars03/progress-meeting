import { usesTurso } from './backend';
import type { Repo } from './repo';
import { SheetsBackend } from './sheets-backend';
import { TursoBackend } from './turso-backend';

export { ConflictError, NotFoundError } from './errors';

/**
 * The app's data, wherever it lives.
 *
 * Still called SheetRepo because 228 call sites say so, and renaming them would
 * bury the change that matters. Which database is behind it is decided by
 * DB_BACKEND -- see backend.ts.
 */
export const SheetRepo: Repo = usesTurso() ? TursoBackend : SheetsBackend;
