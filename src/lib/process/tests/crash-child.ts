/**
 * Test fixture for guard.test.ts (not a test itself): reproduces a worker crash on
 * an unhandled pool 'error' whose error carries the pg client, as pg-pool emits it.
 * argv[2] = "guard" installs the process guard first; "raw" leaves Node's default.
 */
import pg from "pg";
import { installProcessGuard } from "@/lib/process/guard";

if (process.argv[2] === "guard") installProcessGuard("crash-child");
const url = process.env.DATABASE_URL ?? "";
const pool = new pg.Pool({ connectionString: url });
const client = new pg.Client({ connectionString: url });
const err = Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01", client });
setTimeout(() => pool.emit("error", err, client), 0);
setTimeout(() => process.exit(0), 5_000);
