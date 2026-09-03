"use server";

/**
 * Server Action behind the Settings page's "Diagnostic bundle" section.
 *
 * It only ever READS, but what it reads is a summary of the whole local
 * install, so it is gated exactly like the other local-control surfaces
 * (app/actions/mcp.ts, the catalog and MCP endpoints): the request must be
 * addressed to loopback, and a cross-origin `Origin` is refused outright.
 * Next's own Server Action CSRF check compares Origin against Host, and a
 * DNS-rebinding page controls both — so this uses the same FIXED loopback
 * allowlist the endpoints use rather than a match.
 *
 * The bundle is returned to the browser and nowhere else. Nothing here writes
 * a file, and nothing here makes an outbound request: the download is a
 * client-side blob (components/dashboard/diagnostic-bundle.tsx).
 */

import { headers } from "next/headers";
import { isLocalHostHeader, isLocalOrigin } from "@/lib/request-origin";
import { collectDiagnostics, type DiagnosticBundle } from "@/lib/diagnostics";

export async function getDiagnosticBundle(): Promise<DiagnosticBundle> {
  const h = await headers();

  const host = h.get("host");
  if (!host || !isLocalHostHeader(host)) {
    throw new Error(
      "The diagnostic bundle is only served to requests addressed to localhost.",
    );
  }

  // Absent Origin is normal for a same-origin form POST; present-and-remote is
  // a page on the internet trying to read this machine's diagnostics.
  const origin = h.get("origin");
  if (origin && !isLocalOrigin(origin)) {
    throw new Error("The diagnostic bundle refuses cross-origin requests.");
  }

  return collectDiagnostics();
}
