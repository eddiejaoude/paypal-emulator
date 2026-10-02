/**
 * Recorded request → runnable curl command, for the API Requests inspector's
 * "Copy as curl" button. Client-safe and dependency-free.
 *
 * Credentials never leave the log redacted (`Bearer ••••••••`), so the
 * generated command reads them from shell variables instead — the command is
 * safe to paste into a terminal, a bug report, or a script, and it
 * authenticates once those variables are set. A bearer header reads
 * `$PAYPAL_ACCESS_TOKEN`; a Basic one (the token exchange) becomes
 * `-u "$PAYPAL_CLIENT_ID:$PAYPAL_CLIENT_SECRET"`, because a Basic credential
 * is base64(client_id:secret), never the access token (#705).
 *
 * Quoting: every recorded value (URL, headers, body) is single-quoted, so the
 * shell expands nothing in it. The credential variables are the one
 * deliberate exception, and they sit outside those quotes, in double quotes
 * of their own.
 */
import {
  CLIENT_ID_VARIABLE,
  CLIENT_SECRET_VARIABLE,
  TOKEN_VARIABLE,
} from "@/lib/postman";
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

/*
 * The shell references the credentials are read from. Both are built from
 * the names the Postman export declares as its collection variables, so the
 * two substitutions cannot drift apart.
 */

/** Bearer credential: the access token. */
const TOKEN_REFERENCE = `$${TOKEN_VARIABLE}`;

/**
 * Basic credential, passed with curl's `-u user:password`, which is how curl
 * itself builds a Basic header: it base64-encodes the pair, splitting at the
 * first colon (RFC 7617, section 2 forbids a colon in the user id, so that
 * split is the right one). PayPal's own token example passes the pair the
 * same way.
 */
const CLIENT_CREDENTIALS_ARG = `-u "$${CLIENT_ID_VARIABLE}:$${CLIENT_SECRET_VARIABLE}"`;

/**
 * A scheme the shell leaves alone inside double quotes: letters, digits,
 * `-` and `_` (`Bearer`). Anything else came from whatever the client sent,
 * so it stays single-quoted.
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
      // The log stores "Bearer ••••••••"/"Basic ••••••••" — swap the
      // redacted secret for variables the developer fills in.
      const scheme = value.split(" ")[0] || "Bearer";
      // Auth schemes are case-insensitive (RFC 9110, section 11.1).
      lines.push(
        scheme.toLowerCase() === "basic"
          ? CLIENT_CREDENTIALS_ARG
          : `-H ${authorizationArg(scheme)}`,
      );
      continue;
    }
    lines.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }

  if (req.body) {
    lines.push(`--data ${shellQuote(req.body)}`);
  }

  return lines.join(" \\\n  ");
}
