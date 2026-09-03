/**
 * The Server Action behind the diagnostic bundle is a local-control surface:
 * it summarises the whole install, so a page on the internet must not be able
 * to invoke it. Next's own Server Action CSRF check compares Origin to Host,
 * which a DNS-rebinding page controls on both sides — the action therefore
 * applies the FIXED loopback allowlist, and this is where that is proved.
 *
 * Unit-tested rather than driven over HTTP for the same reason
 * local-control-gate.test.ts is: the tunnel host gate (proxy.ts) answers a
 * non-loopback Host before any route runs, so the action's own refusal is
 * only reachable from here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

process.env.STUDIO_DATA_DIR = mkdtempSync(`${tmpdir()}/studio-diag-gate-`);

let requestHeaders: Record<string, string> = {};

vi.mock("next/headers", () => ({
  headers: async () => new Headers(requestHeaders),
}));

// The collection itself is covered against a real database in
// diagnostics-redaction.test.ts; here the gate is the subject, so the bundle
// is a stand-in and no SQLite file is opened.
const collectDiagnostics = vi.fn(async () => ({ schemaVersion: 1 }));
vi.mock("@/lib/diagnostics", () => ({
  collectDiagnostics: () => collectDiagnostics(),
}));

beforeEach(() => {
  collectDiagnostics.mockClear();
});

describe("getDiagnosticBundle", () => {
  it("serves a loopback request with no Origin", async () => {
    const { getDiagnosticBundle } = await import("@/app/actions/diagnostics");
    for (const host of ["127.0.0.1:2999", "localhost:2999", "[::1]:2999"]) {
      requestHeaders = { host };
      await expect(getDiagnosticBundle()).resolves.toMatchObject({
        schemaVersion: 1,
      });
    }
  });

  it("serves the dashboard's own same-origin request", async () => {
    const { getDiagnosticBundle } = await import("@/app/actions/diagnostics");
    requestHeaders = {
      host: "localhost:2999",
      origin: "http://localhost:2999",
    };
    await expect(getDiagnosticBundle()).resolves.toMatchObject({
      schemaVersion: 1,
    });
  });

  it("refuses a request addressed to anything but this machine", async () => {
    const { getDiagnosticBundle } = await import("@/app/actions/diagnostics");
    for (const host of [
      "studio.internal.example.com",
      "localhost.evil.example.com",
      "10.0.0.4:2999",
    ]) {
      requestHeaders = { host };
      await expect(getDiagnosticBundle()).rejects.toThrow(/localhost/);
    }
    requestHeaders = {};
    await expect(getDiagnosticBundle()).rejects.toThrow(/localhost/);
    expect(collectDiagnostics).not.toHaveBeenCalled();
  });

  it("refuses a drive-by page's cross-origin request", async () => {
    const { getDiagnosticBundle } = await import("@/app/actions/diagnostics");
    requestHeaders = {
      host: "127.0.0.1:2999",
      origin: "https://evil.example.com",
    };
    await expect(getDiagnosticBundle()).rejects.toThrow(/cross-origin/);
    expect(collectDiagnostics).not.toHaveBeenCalled();
  });
});
