import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL not set"); process.exit(1); }
// Migrations always run against the real cluster: verify its certificate, no fallback.
const ca = process.env.DATABASE_CA_CERT?.trim();
if (!ca) { console.error("DATABASE_CA_CERT not set (PEM of the database cluster CA)"); process.exit(1); }
// Errors print a code and a redacted, bounded message only: a pg error can carry the client
// (and with it the connection parameters), so the error object is never printed.
let pw = "";
try { pw = decodeURIComponent(new URL(url).password); } catch { /* not a URL: only the pattern below applies */ }
const safe = (e) => {
  let m = String(e?.message ?? "non-error value").split(url).join("***");
  if (pw.length >= 4) m = m.split(pw).join("***");
  m = m.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1***@").slice(0, 300);
  return `${typeof e?.code === "string" ? e.code : "unknown"}: ${m}`;
};
const die = (e) => { console.error(`db:migrate failed: ${safe(e)}`); process.exit(1); };
process.on("uncaughtException", die);
process.on("unhandledRejection", die);
const pool = new pg.Pool({ connectionString: url, ssl: { ca, rejectUnauthorized: true } });
pool.on("error", (e) => console.error(`db:migrate pool error: ${safe(e)}`));
try {
  const db = drizzle(pool);
  await migrate(db, { migrationsFolder: "./src/lib/db/migrations" });
  const { rows } = await pool.query("select table_name from information_schema.tables where table_schema='public' order by table_name");
  console.log("tables:", rows.map((r) => r.table_name).join(", "));
  await pool.end();
} catch (e) {
  die(e);
}
