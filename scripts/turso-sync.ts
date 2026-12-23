/**
 * Fill Turso from the Google Sheet, then compare the two cell by cell.
 *
 * The sheet is only ever read. Run it as often as wanted while testing: it
 * replaces everything in Turso with what the sheet holds now.
 *
 *   npm run db:turso-sync                 copy, then compare
 *   npm run db:turso-sync -- --verify     compare only, change nothing
 *   npm run db:turso-sync -- --discard    copy even if Turso holds changes the
 *                                         sheet does not (a tester's, say)
 *
 * Needs TURSO_DATABASE_URL and TURSO_AUTH_TOKEN beside the usual sheet settings
 * in .env.local.
 */
import { usesTurso } from '../src/lib/db/backend';
import { getDb } from '../src/lib/db/turso-client';
import { TABLES } from '../src/lib/db/turso-schema';
import { WouldEraseError, compare, copyToTurso, readSheet, readTurso } from '../src/lib/db/turso-sync';

async function main(): Promise<number> {
  const verifyOnly = process.argv.includes('--verify');
  const discard = process.argv.includes('--discard');

  if (usesTurso() && !verifyOnly) {
    console.error('DB_BACKEND is turso: the app works there now, and the sheet is the older copy. Nothing was changed.');
    return 1;
  }

  const db = await getDb();
  console.log(`Turso: ${process.env.TURSO_DATABASE_URL}`);

  const sheet = await readSheet();
  if (!verifyOnly) await copyToTurso(db, sheet, { discard });

  const turso = await readTurso(db);
  for (const table of TABLES) {
    if (sheet[table].length || turso[table].length) {
      console.log(`  ${table.padEnd(20)} sheet ${String(sheet[table].length).padStart(5)}   turso ${String(turso[table].length).padStart(5)}`);
    }
  }

  const differences = compare(sheet, turso);
  if (differences.length === 0) {
    console.log('Identical: every row, every cell, in the same order.');
    return 0;
  }
  console.log(`${differences.length} difference(s):`);
  for (const d of differences.slice(0, 50)) console.log(`  ${d.table} ${d.id} ${d.what}`);
  if (differences.length > 50) console.log(`  ... and ${differences.length - 50} more`);
  return 1;
}

main()
  .catch((error) => {
    if (error instanceof WouldEraseError) {
      console.error(`${error.message}. Nothing was changed. If they are only test writes, add --discard.`);
    } else {
      console.error(error);
    }
    return 1;
  })
  .then((code) => process.exit(code));
