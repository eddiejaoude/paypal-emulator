/**
 * Recorded request → runnable curl command, for the API Requests inspector's
 * "Copy as curl" button. Client-safe and dependency-free.
 *
 * Credentials never leave the log redacted (`Bearer ••••••••`), so the
 * generated command substitutes a shell variable instead — the command is
 * safe to paste into a terminal, a bug report, or a script.
 */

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

const REDACTION_MARK = "•";

export function buildCurlCommand(req: RecordedRequest): string {
  const method = req.method.toUpperCase();
  const lines: string[] = [];

  lines.push(
    `curl${method === "GET" ? "" : ` -X ${method}`} ${shellQuote(req.url)}`,
  );

  for (const [name, value] of Object.entries(req.headers)) {
    if (!value) continue;
    if (
      name.toLowerCase() === "authorization" &&
      value.includes(REDACTION_MARK)
    ) {
      // The log stores "Bearer ••••••••"/"Basic ••••••••" — keep the scheme,
      // swap the redacted secret for an env var the developer fills in.
      const scheme = value.split(" ")[0] || "Bearer";
      lines.push(
        `-H ${shellQuote(`Authorization: ${scheme} $PAYPAL_ACCESS_TOKEN`)}`,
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
