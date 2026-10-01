/**
 * Recorded request → runnable curl command, for the API Requests inspector's
 * "Copy as curl" button. Client-safe and dependency-free.
 *
 * Credentials never leave the log redacted (`Bearer ••••••••`), so the
 * generated command reads the token from `$PAYPAL_ACCESS_TOKEN` instead — the
 * command is safe to paste into a terminal, a bug report, or a script, and it
 * authenticates once that variable is set.
 *
 * Quoting: every recorded value (URL, headers, body) is single-quoted, so the
 * shell expands nothing in it. The token variable is the one deliberate
 * exception, and it sits outside those quotes, in double quotes of its own.
 */
import { TOKEN_VARIABLE } from "@/lib/postman";
import { MASK } from "@/lib/redact";

export interface RecordedRequest {
  method: string;
  /** Full URL including any query string. */
  url: string;
  headers: Record<string, string>;
  /** Raw request body, if one was recorded. */
  body?: string;
}

/** Single-quote a value for POSIX shells ('\'' escapes embedded quotes). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * The shell reference the Authorization header reads the token from. Same
 * name the Postman export declares as its collection variable, so the two
 * substitutions cannot drift apart.
 */
const TOKEN_REFERENCE = `$${TOKEN_VARIABLE}`;

/**
 * A scheme the shell leaves alone inside double quotes: letters, digits,
 * `-` and `_` (`Bearer`, `Basic`). Anything else came from whatever the
 * client sent, so it stays single-quoted.
 */
const PLAIN_SCHEME = /^[A-Za-z0-9_-]+$/;

/**
 * `-H` argument for the redacted Authorization header. The variable must sit
 * outside single quotes, or curl sends the literal text
 * `$PAYPAL_ACCESS_TOKEN` and the call answers 401 (#632). The common case
 * reads as one double-quoted word; an unusual scheme is single-quoted and
 * the double-quoted variable is spliced on after it, so the scheme itself
 * is never expanded.
 */
function authorizationArg(scheme: string): string {
  return PLAIN_SCHEME.test(scheme)
    ? `"Authorization: ${scheme} ${TOKEN_REFERENCE}"`
    : `${shellQuote(`Authorization: ${scheme} `)}"${TOKEN_REFERENCE}"`;
}

export function buildCurlCommand(req: RecordedRequest): string {
  const method = req.method.toUpperCase();
  const lines: string[] = [];

  lines.push(
    `curl${method === "GET" ? "" : ` -X ${method}`} ${shellQuote(req.url)}`,
  );

  for (const [name, value] of Object.entries(req.headers)) {
    if (!value) continue;
    if (name.toLowerCase() === "authorization" && value.includes(MASK)) {
      // The log stores "Bearer ••••••••"/"Basic ••••••••" — keep the scheme,
      // swap the redacted secret for an env var the developer fills in.
      const scheme = value.split(" ")[0] || "Bearer";
      lines.push(`-H ${authorizationArg(scheme)}`);
      continue;
    }
    lines.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }

  if (req.body) {
    lines.push(`--data ${shellQuote(req.body)}`);
  }

  return lines.join(" \\\n  ");
}
