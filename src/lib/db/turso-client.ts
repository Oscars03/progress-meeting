import type { Client } from '@libsql/client';

/**
 * The connection to Turso.
 *
 * The two settings have the names Turso's own Vercel integration gives them,
 * so a database created there needs nothing copied by hand. A `file:` address
 * opens a database on this machine instead, which is what the tests use.
 */

/** One statement and what goes in its question marks. */
export type Statement = { sql: string; args: (string | number)[] };

let db: Promise<Client> | null = null;

export function getDb(): Promise<Client> {
  if (!db) {
    db = connect();
    // A failed start must not be remembered, or every later request gets it too.
    db.catch(() => {
      db = null;
    });
  }
  return db;
}

async function connect(): Promise<Client> {
  const url = process.env.TURSO_DATABASE_URL;
  if (!url) throw new Error('TURSO_DATABASE_URL is not defined');

  // Loaded here so a deployment still on Google Sheets never loads the driver.
  // The web build speaks plain HTTP and carries no compiled SQLite, which a
  // server talking to a database elsewhere has no use for.
  if (url.startsWith('file:')) {
    const { createClient } = await import('@libsql/client/node');
    // No `timeout`: it waits for a busy file by stopping the whole process,
    // the transaction it is waiting for included. turso-backend.ts tries again.
    return createClient({ url });
  }
  const { createClient } = await import('@libsql/client/web');
  return createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN });
}

/** Test seam: use this database instead of connecting to one. */
export function setDb(next: Client | null): void {
  db = next ? Promise.resolve(next) : null;
}
