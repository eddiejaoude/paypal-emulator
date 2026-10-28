"use server";

/**
 * The debugging session export (#360), behind a Server Action.
 *
 * It only READS: the journey's evidence through the same resolver the
 * journey page uses (resolveJourneyEvidence), the mode, and the active
 * profile's display name. Nothing here writes a row, a file or a setting, and
 * nothing makes an outbound request, so exporting cannot change PayPal Emulator or
 * PayPal. What crosses to the browser is the preview (every file's full text)
 * and the zip built from those same strings, base64-encoded; the SAVE is
 * client-side, the way the fixture library's and the diagnostic bundle's are,
 * because PayPal Emulator exposes no file endpoint.
 *
 * Gated with `assertLocalRequest` like the diagnostic bundle: the session
 * carries the developer's own recorded traffic, so a tunnelled or
 * cross-origin invocation is refused before anything is read.
 */

import {
  assertLocalRequest,
  fail,
  failThrown,
  type ActionResult,
} from "@/app/actions/result";
import { listProfileSummaries } from "@/lib/credential-profiles";
import {
  buildDebugSession,
  MAX_EXCLUDED_RECORDS,
  type DebugSession,
} from "@/lib/debug-session";
import { getMode } from "@/lib/env";
import {
  MAX_SEED_ID_LENGTH,
  resolveJourneyEvidence,
} from "@/lib/journey-store";
import { nowIso } from "@/lib/now";
import { zipStore } from "@/lib/zip";
import pkg from "@/package.json";

export interface DebugSessionArchive extends DebugSession {
  /** `<folder>.zip`. */
  fileName: string;
  /** The zip of `files` under `folder/`, base64-encoded for the trip. */
  base64: string;
}

export type DebugSessionResult = ActionResult<{
  session?: DebugSessionArchive;
}>;

/** The longest record key the selection accepts: `resource:<kind>:<id>`. */
const MAX_RECORD_KEY_LENGTH = 128;

export async function exportDebugSession(input: {
  journeyId: string;
  notes: string;
  exclude: readonly string[];
}): Promise<DebugSessionResult> {
  await assertLocalRequest("debugging session export");

  const { journeyId, notes, exclude } = input;
  if (
    typeof journeyId !== "string" ||
    journeyId.trim() === "" ||
    journeyId.length > MAX_SEED_ID_LENGTH
  ) {
    return fail(
      "That journey id is not one PayPal Emulator can look up, so nothing was exported. Open the journey again and export from its page.",
    );
  }
  if (typeof notes !== "string") {
    return fail(
      "The reproduction notes did not arrive as text, so nothing was exported. Edit the notes and preview again.",
    );
  }
  if (
    !Array.isArray(exclude) ||
    exclude.length > MAX_EXCLUDED_RECORDS ||
    !exclude.every(
      (key) => typeof key === "string" && key.length <= MAX_RECORD_KEY_LENGTH,
    )
  ) {
    return fail(
      "The record selection was not one PayPal Emulator recognizes, so nothing was exported. Reload the journey and choose the records again.",
    );
  }

  try {
    const [evidence, mode, profiles] = await Promise.all([
      resolveJourneyEvidence(journeyId),
      getMode(),
      listProfileSummaries(),
    ]);
    if (!evidence) {
      return fail(
        "PayPal Emulator holds no journey or recorded record with that id, so there is nothing to export. Reload the page to see whether it still exists.",
      );
    }
    const session = buildDebugSession({
      generatedAt: nowIso(),
      version: pkg.version,
      mode,
      profileLabel: profiles.find((profile) => profile.active)?.label ?? null,
      evidence,
      notes,
      exclude,
    });
    const zip = zipStore(
      session.files.map((file) => ({
        name: `${session.folder}/${file.name}`,
        text: file.text,
      })),
    );
    return {
      success: true,
      session: {
        ...session,
        fileName: `${session.folder}.zip`,
        base64: zip.toString("base64"),
      },
    };
  } catch (err) {
    return failThrown("build the debugging session", err);
  }
}
