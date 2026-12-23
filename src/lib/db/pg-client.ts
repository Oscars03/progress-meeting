/**
 * The connection to Postgres.
 *
 * Plain `pg`, so any Postgres will do: nothing here knows whose it is, and
 * changing provider is changing DATABASE_URL.
 */

type Result = { rows: Record<string, unknown>[] };

export type Queryable = {
  query(text: string, params?: unknown[]): Promise<Result>;
};

export type Db = Queryable & {
  /** All of it or none of it. */
  transaction<T>(work: (tx: Queryable) => Promise<T>): Promise<T>;
};

let db: Promise<Db> | null = null;

export function getDb(): Promise<Db> {
  if (!db) {
    db = connect();
    // A failed start must not be remembered, or every later request gets it too.
    db.catch(() => {
      db = null;
    });
  }
  return db;
}

async function connect(): Promise<Db> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is not defined');

  // Loaded here so a deployment still on Google Sheets never loads the driver.
  const { Pool } = await import('pg');
  const pool = new Pool({
    connectionString,
    // Small on purpose: every server instance has a pool of its own, and a
    // free database allows few connections in all.
    max: 5,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 15_000,
  });
  // Without a listener, a connection the server closes while idle -- which is
  // what a database that sleeps does -- brings the whole process down.
  pool.on('error', (error) => console.error('postgres: idle connection lost:', error.message));

  if (process.env.VERCEL) {
    const { attachDatabasePool } = await import('@vercel/functions');
    attachDatabasePool(pool);
  }

  return {
    query: (text, params) => pool.query(text, params),
    async transaction(work) {
      const client = await pool.connect();
      let broken = false;
      try {
        await client.query('BEGIN');
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {
          broken = true;
        });
        throw error;
      } finally {
        // A connection that could not roll back is not one to hand out again.
        client.release(broken);
      }
    },
  };
}

/** Test seam: use this database instead of connecting to one. */
export function setDb(next: Db | null): void {
  db = next ? Promise.resolve(next) : null;
}
