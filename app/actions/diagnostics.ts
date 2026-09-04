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

import { assertLocalRequest } from "@/app/actions/result";
import { collectDiagnostics, type DiagnosticBundle } from "@/lib/diagnostics";

export async function getDiagnosticBundle(): Promise<DiagnosticBundle> {
  await assertLocalRequest("diagnostic bundle");

  return collectDiagnostics();
}
