"use server";

/**
 * The webhook fixture library export, behind a Server Action.
 *
 * The payloads are built by the emulator's own code and the headers are
 * signed with its per-install key, both of which are server-only, so the
 * archive cannot be assembled in the browser. What crosses is the zip,
 * base64-encoded; the SAVE is client-side (`URL.createObjectURL`), the way
 * the diagnostic bundle's download is — PayPal Emulator exposes no file endpoint and a
 * generated archive is not a reason to add one.
 *
 * Gated with `assertLocalRequest`: the archive describes the developer's own
 * seeded data and carries signatures made with this install's key, so a
 * tunnelled or cross-origin invocation is refused here rather than left to
 * proxy.ts alone.
 */

import {
  assertLocalRequest,
  fail,
  type ActionResult,
} from "@/app/actions/result";
import {
  buildFixtureLibraryArchive,
  type FixtureLibraryArchive,
} from "@/lib/fixture-library";

export type FixtureLibraryResult = ActionResult<{
  archive?: FixtureLibraryArchive;
}>;

export async function exportFixtureLibrary(): Promise<FixtureLibraryResult> {
  await assertLocalRequest("fixture library export");

  try {
    return { success: true, archive: await buildFixtureLibraryArchive() };
  } catch (err) {
    return fail(
      err instanceof Error
        ? `Could not build the fixture library: ${err.message}`
        : "Could not build the fixture library.",
    );
  }
}
