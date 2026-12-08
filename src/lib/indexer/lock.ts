/**
 * The indexer lock: a Postgres session advisory lock held by the running indexer
 * for its whole life, on a dedicated connection. It keeps two indexers from
 * writing the same index, and it lets `pnpm indexer:reset` refuse while an
 * indexer is running (the reset takes the same key as a transaction lock).
 *
 * Data source (Rule 7): the index database at DATABASE_URL.
 */
import pg from "pg";
import { dbSslOptions } from "@/lib/db/client";
import { safeErrorFields } from "@/lib/db/safeError";

/** Advisory-lock key shared by the indexer and the reset command. */
export const INDEXER_LOCK_KEY = 402040001;

export interface IndexerLock {
  release(): Promise<void>;
}

/**
 * Takes the indexer lock on its own connection, or returns null if another
 * session holds it. The lock lasts until `release()` or until the process (and
 * so the connection) ends.
 */
export async function acquireIndexerLock(
  connectionString: string | undefined = process.env.DATABASE_URL,
): Promise<IndexerLock | null> {
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const client = new pg.Client({ connectionString, ssl: dbSslOptions() });
  // Listen from the start: an 'error' with no listener crashes the process and prints the client.
  // A dropped connection drops the lock: once held, fail loudly rather than keep writing unlocked.
  let held = false;
  client.on("error", (err) => {
    const { code, message } = safeErrorFields(err);
    console.error(`[indexer] indexer-lock connection error (${code}): ${message}${held ? "; exiting" : ""}`);
    if (held) process.exit(1);
  });
  await client.connect();
  try {
    const { rows } = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [INDEXER_LOCK_KEY]);
    if (!rows[0]?.ok) {
      await client.end();
      return null;
    }
  } catch (e) {
    await client.end();
    throw e;
  }
  held = true;
  return {
    async release() {
      held = false;
      await client.query("select pg_advisory_unlock($1)", [INDEXER_LOCK_KEY]);
      await client.end();
    },
  };
}
