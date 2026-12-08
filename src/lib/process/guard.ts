/**
 * Process-level guard for the always-on workers (verify worker, indexer) and the
 * one-shot database scripts. An uncaught exception or unhandled rejection is
 * reported as ONE JSON line holding a code and a bounded, redacted message, and
 * the process exits non-zero so systemd restarts it. Node's default crash output
 * (which inspects the error and everything attached to it) never runs.
 *
 * Data source: the thrown value; redaction via src/lib/db/safeError.ts.
 */
import { safeErrorFields } from "@/lib/db/safeError";

export interface GuardDeps {
  write: (line: string) => void;
  exit: (code: number) => void;
}

const defaultDeps: GuardDeps = {
  write: (line) => process.stderr.write(`${line}\n`),
  exit: (code) => process.exit(code),
};

/** Reports `err` safely as `<name>.<kind>` and exits with `code` (default 1). */
export function fatal(name: string, kind: string, err: unknown, code = 1, deps: GuardDeps = defaultDeps): void {
  try {
    deps.write(JSON.stringify({ level: "error", event: `${name}.${kind}`, ...safeErrorFields(err) }));
  } catch {
    /* the report must never stop the exit */
  } finally {
    deps.exit(code);
  }
}

/** Installs the uncaughtException / unhandledRejection handlers on `proc`. */
export function installProcessGuard(
  name: string,
  proc: Pick<NodeJS.Process, "on"> = process,
  deps: GuardDeps = defaultDeps,
): void {
  proc.on("uncaughtException", (err: unknown) => fatal(name, "uncaught_exception", err, 1, deps));
  proc.on("unhandledRejection", (reason: unknown) => fatal(name, "unhandled_rejection", reason, 1, deps));
}
