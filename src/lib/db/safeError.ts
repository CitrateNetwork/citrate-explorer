/**
 * Safe error reporting for database paths. A node-postgres error can carry the
 * client that raised it (pg-pool sets `err.client` on idle-client errors), and
 * the client holds its connection parameters. So error paths log ONLY a short
 * error code and a bounded message with credentials removed, never the error
 * object, a client, a pool or a config.
 *
 * Data source: the error value itself; the credential to scrub comes from
 * DATABASE_URL (and PGPASSWORD when set) in the process environment.
 */

/** Longest message kept in a log line. */
export const MAX_ERROR_MESSAGE = 300;

const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi;
const KEY_VALUE_SECRET = /\b(password|passwd|pwd)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&)]+)/gi;
const SAFE_CODE = /^[A-Za-z0-9_.-]{1,32}$/;

/** Credentials from the environment that must never appear in a log line. */
export function knownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out = new Set<string>();
  const add = (s: string | undefined) => {
    if (s && s.length >= 4) out.add(s);
  };
  const url = env.DATABASE_URL;
  if (url) {
    try {
      const pw = new URL(url).password;
      add(pw);
      try {
        add(decodeURIComponent(pw));
      } catch {
        /* a malformed escape: the raw form is already added */
      }
    } catch {
      /* not a parseable URL: the userinfo pattern below still strips it */
    }
    add(url);
  }
  add(env.PGPASSWORD);
  return [...out];
}

/** Removes URL userinfo, `password=` style values and every known secret from `text`. */
export function redactSecrets(text: string, secrets: string[] = knownSecrets()): string {
  let s = text;
  // Longest first, so a whole connection string goes before the password inside it.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret) s = s.split(secret).join("***");
  }
  return s.replace(URL_USERINFO, "$1***@").replace(KEY_VALUE_SECRET, "$1$2***");
}

/**
 * The only fields an error path may log: a code and a bounded, redacted message.
 * `extraSecrets` adds to the environment's credentials; it never replaces them.
 */
export function safeErrorFields(err: unknown, extraSecrets: string[] = []): { code: string; message: string } {
  let code = "unknown";
  let message = "non-error value";
  try {
    if (err && typeof err === "object") {
      const c = (err as { code?: unknown }).code;
      if (typeof c === "string" && SAFE_CODE.test(c)) code = c;
      else if (typeof c === "number" && Number.isFinite(c)) code = String(c);
      const m = (err as { message?: unknown }).message;
      if (typeof m === "string") message = m;
    } else if (typeof err === "string") {
      message = err;
    }
  } catch {
    /* a hostile getter: keep the defaults */
  }
  message = redactSecrets(message, [...knownSecrets(), ...extraSecrets]).replace(/\s+/g, " ").trim();
  if (message.length > MAX_ERROR_MESSAGE) message = `${message.slice(0, MAX_ERROR_MESSAGE)}...`;
  return { code, message };
}

/**
 * Exponential backoff for a loop that keeps failing: base * 2^(failures-1), capped.
 * A zero, negative or non-numeric base (a bad env value) falls back to 1 s, so a
 * failing loop can never spin hot.
 */
export function backoffMs(consecutiveFailures: number, baseMs: number, maxMs: number): number {
  const base = Number.isFinite(baseMs) && baseMs >= 1 ? baseMs : 1_000;
  const cap = Number.isFinite(maxMs) && maxMs >= base ? maxMs : base;
  if (!(consecutiveFailures > 0)) return base;
  const exp = Math.min(Math.floor(consecutiveFailures) - 1, 30);
  return Math.min(cap, base * 2 ** Math.max(0, exp));
}
