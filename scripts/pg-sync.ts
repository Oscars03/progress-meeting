/**
 * Fill Postgres from the Google Sheet, then compare the two cell by cell.
 *
 * The sheet is only ever read. Run it as often as wanted while testing: it
 * replaces everything in Postgres with what the sheet holds now.
 *
 *   npm run db:pg-sync                 copy, then compare
 *   npm run db:pg-sync -- --verify     compare only, change nothing
 *   npm run db:pg-sync -- --discard    copy even if Postgres holds changes the
 *                                      sheet does not (a tester's, say)
 *
 * Needs DATABASE_URL beside the usual sheet settings in .env.local.
 */
import { usesPostgres } from '../src/lib/db/backend';
import { getDb } from '../src/lib/db/pg-client';
import { TABLES } from '../src/lib/db/pg-schema';
import { WouldEraseError, compare, copyToPg, readPg, readSheet } from '../src/lib/db/pg-sync';

async function main(): Promise<number> {
  const verifyOnly = process.argv.includes('--verify');
  const discard = process.argv.includes('--discard');

  if (usesPostgres() && !verifyOnly) {
    console.error('DB_BACKEND is postgres: the app works there now, and the sheet is the older copy. Nothing was changed.');
    return 1;
  }

  const db = await getDb();
  // The host only -- the rest of the address is a password.
  console.log(`Postgres: ${new URL(process.env.DATABASE_URL!).host}`);

  const sheet = await readSheet();
  if (!verifyOnly) await copyToPg(db, sheet, { discard });

  const pg = await readPg(db);
  for (const table of TABLES) {
    if (sheet[table].length || pg[table].length) {
      console.log(`  ${table.padEnd(20)} sheet ${String(sheet[table].length).padStart(5)}   postgres ${String(pg[table].length).padStart(5)}`);
    }
  }

  const differences = compare(sheet, pg);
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
