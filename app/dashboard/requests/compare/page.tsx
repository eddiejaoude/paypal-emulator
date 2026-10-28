import type { Metadata } from "next";
import {
  ContractComparison,
  type CompareSide,
  type SandboxCandidate,
} from "@/components/dashboard/contract-compare";
import { ButtonLink } from "@/components/ui/button";
import {
  getApiLogById,
  getApiLogs,
  getResourceRefsForLogs,
  type ApiLogEntry,
} from "@/lib/api-log-store";
import { withDbEnv } from "@/lib/db";
import {
  compareRecordings,
  isEmulatorCandidate,
  sandboxEligibility,
} from "@/lib/emulator/contract-compare";
import type { ResourceRef } from "@/lib/request-correlation";
import { firstParam } from "@/lib/search-params";
import { activeProfileIdSync, type DbEnv } from "@/lib/state-store";

export const metadata: Metadata = { title: "Compare with the emulator" };

/**
 * How many of the newest recorded calls each environment offers. The same
 * window the unfiltered API Requests list shows, so a call a developer can
 * see there can be picked here.
 */
const CANDIDATE_LIMIT = 100;

/**
 * Compare a sandbox answer with the emulator's (#358).
 *
 * Under /dashboard/requests for the reason Recurring errors is: a second
 * reading of the same log, so the rail keeps API Requests highlighted.
 *
 * It reads BOTH environments' files whatever mode the UI is in, through
 * `withDbEnv`: the sandbox half from the active sandbox profile's file (and
 * cassette replays of a sandbox session from the offline file), the
 * emulator half from the offline file. That is the one thing a developer
 * cannot do from API Requests, which shows the current mode's file only.
 *
 * Read-only, and it sends nothing: the comparison is of two recordings
 * (lib/emulator/contract-compare.ts says why), selected by id in the URL so
 * a comparison can be linked and reloaded. An id that names no recording is
 * said to, rather than ignored.
 */
export default async function CompareWithEmulatorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const sandboxId = firstParam(params.sandbox);
  const emulatorId = firstParam(params.emulator);
  const profileId = activeProfileIdSync();
  const sandboxEnv: DbEnv | null =
    profileId === null ? null : { sandbox: profileId };

  // Every read is independent of the others, so they go out together.
  const [sandboxLogs, offlineLogs, pickedSandbox, pickedEmulator] =
    await Promise.all([
      sandboxEnv === null
        ? Promise.resolve<ApiLogEntry[]>([])
        : withDbEnv(sandboxEnv, () => getApiLogs(CANDIDATE_LIMIT)),
      withDbEnv("offline", () => getApiLogs(CANDIDATE_LIMIT)),
      sandboxId === undefined
        ? Promise.resolve(undefined)
        : findSandboxRecording(sandboxId, sandboxEnv),
      emulatorId === undefined
        ? Promise.resolve(undefined)
        : findRecording(emulatorId, "offline"),
    ]);

  const candidates: SandboxCandidate[] = [
    ...sandboxLogs.filter((log) => log.target === "sandbox"),
    ...offlineLogs.filter((log) => log.target === "cassette"),
  ]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, CANDIDATE_LIMIT)
    .map((log) => ({ log, verdict: sandboxEligibility(log) }));

  const sandboxVerdict = pickedSandbox
    ? sandboxEligibility(pickedSandbox.log)
    : undefined;
  const row = sandboxVerdict?.ok ? sandboxVerdict.row : null;
  const emulatorCandidates =
    row === null
      ? []
      : offlineLogs.filter((log) => isEmulatorCandidate(log, row));

  const result =
    pickedSandbox && pickedEmulator
      ? compareRecordings(pickedSandbox.log, pickedEmulator.log)
      : undefined;

  // The ids each recording named, read from the file it lives in. Shown on
  // their own side, never joined: a sandbox order and an emulator order are
  // different resources.
  const [sandboxRefs, emulatorRefs] = await Promise.all([
    pickedSandbox ? refsFor(pickedSandbox) : Promise.resolve([]),
    pickedEmulator ? refsFor(pickedEmulator) : Promise.resolve([]),
  ]);

  const sandbox: CompareSide | undefined = pickedSandbox && {
    log: pickedSandbox.log,
    refs: sandboxRefs,
  };
  const emulator: CompareSide | undefined = pickedEmulator && {
    log: pickedEmulator.log,
    refs: emulatorRefs,
  };

  return (
    <div className="flex flex-col gap-6 p-4 sm:p-6 lg:p-8">
      <div>
        <ButtonLink
          href="/dashboard/requests"
          variant="link"
          className="text-xs text-blue-400 hover:text-blue-300"
        >
          Back to API Requests
        </ButtonLink>
        <h1 className="mt-2 text-xl font-semibold text-zinc-50">
          Compare with the emulator
        </h1>
        <p className="mt-1 text-sm text-zinc-400">
          Pick a call your app made against PayPal&apos;s sandbox and a call it
          made to the same operation offline. PayPal Emulator compares the two
          recorded answers field by field, after normalizing the values that
          differ by construction, and classifies every difference against the
          contract suite&apos;s measurements.
        </p>
        <p className="mt-1 text-sm text-zinc-400">
          Nothing is sent to compare: PayPal Emulator reads two recordings. The
          sandbox and the emulator never share a resource, so their ids are
          listed apart and are never matched.
        </p>
      </div>

      <ContractComparison
        hasSandboxProfile={sandboxEnv !== null}
        candidateLimit={CANDIDATE_LIMIT}
        candidates={candidates}
        sandboxId={sandboxId}
        sandbox={sandbox}
        sandboxVerdict={sandboxVerdict}
        emulatorId={emulatorId}
        emulator={emulator}
        emulatorCandidates={emulatorCandidates}
        result={result}
      />
    </div>
  );
}

interface Found {
  log: ApiLogEntry;
  env: DbEnv;
}

async function findRecording(
  id: string,
  env: DbEnv,
): Promise<Found | undefined> {
  const log = await withDbEnv(env, () => getApiLogById(id));
  return log === undefined ? undefined : { log, env };
}

/**
 * A sandbox recording lives in the profile's file, or in the offline file
 * when it is a cassette replay of one. The profile's file is asked first
 * because that is where a forwarded call is written.
 */
async function findSandboxRecording(
  id: string,
  sandboxEnv: DbEnv | null,
): Promise<Found | undefined> {
  const [inProfile, inOffline] = await Promise.all([
    sandboxEnv === null
      ? Promise.resolve(undefined)
      : findRecording(id, sandboxEnv),
    findRecording(id, "offline"),
  ]);
  return inProfile ?? inOffline;
}

async function refsFor(found: Found): Promise<ResourceRef[]> {
  const refs = await withDbEnv(found.env, () =>
    getResourceRefsForLogs([found.log.id]),
  );
  return refs[found.log.id] ?? [];
}
