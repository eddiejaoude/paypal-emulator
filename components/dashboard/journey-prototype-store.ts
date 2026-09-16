import {
  DEFAULT_RECORDING,
  DEFAULT_SOURCE,
  RECORDINGS,
  SOURCES,
  type SourceId,
} from "@/components/dashboard/journey-fixtures";

/**
 * Where the journey prototypes keep their state: the open recording session
 * and the journeys already saved.
 *
 * localStorage, because the prototype has no server side yet. It is not a
 * stand-in for the product's storage, it is what makes the workflow walkable:
 * a recording started on /dashboard/journeys/record is listed on
 * /dashboard/journeys and opens at /dashboard/journeys/<id> afterwards, and a
 * reload resumes rather than restarts. The product holds the same shapes
 * against the recording-session id, server side.
 *
 * Every read narrows: a hand-edited value, or one written by an older build
 * of this branch, must leave the page working rather than throw inside a
 * render. Both readers return a default rather than null for that reason, and
 * both drop the stored value when they cannot trust it.
 */

export type Stage = "choose" | "recording";

export type SecondRoot = "none" | "offered" | "kept" | "switched";

/** The open session. `cursor` is how far the recording's evidence has got. */
export interface StoredSession {
  stage: Stage;
  sourceId: SourceId;
  recordingId: string;
  cursor: number;
  secondRoot: SecondRoot;
}

/** One journey the developer has saved, in the order it was recorded. */
export interface SavedJourney {
  id: string;
  recordingId: string;
  sourceId: SourceId;
  /** How much evidence the recording held when it was saved. */
  cursor: number;
  /** ISO timestamp, from the browser that saved it. */
  savedAt: string;
}

export const SESSION_KEY = "studio.journeys.recording-prototype";

export const SAVED_KEY = "studio.journeys.saved-prototype";

/* A session is either being set up or live. Saving navigates to the saved
   journey and clears the session, so there is no third stage: a "saved" stage
   left behind by an older build is not in this list, so parseSession rejects
   it and readSession drops the key and returns to the chooser. */
const STAGES: readonly Stage[] = ["choose", "recording"];

const SECOND_ROOTS: readonly SecondRoot[] = [
  "none",
  "offered",
  "kept",
  "switched",
];

export const SESSION_DEFAULT: StoredSession = {
  stage: "choose",
  sourceId: DEFAULT_SOURCE.id,
  recordingId: DEFAULT_RECORDING.id,
  cursor: -1,
  secondRoot: "none",
};

function clampCursor(recordingId: string, cursor: number): number {
  const recording =
    RECORDINGS.find((candidate) => candidate.id === recordingId) ??
    DEFAULT_RECORDING;
  return Math.min(Math.max(cursor, -1), recording.events.length - 1);
}

function parseSession(raw: string): StoredSession | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  const stage = STAGES.find((value) => value === candidate.stage);
  const source = SOURCES.find((value) => value.id === candidate.sourceId);
  const recording = RECORDINGS.find(
    (value) => value.id === candidate.recordingId,
  );
  const secondRoot = SECOND_ROOTS.find(
    (value) => value === candidate.secondRoot,
  );
  const { cursor } = candidate;
  if (!stage || !source || !recording || !secondRoot) return null;
  if (typeof cursor !== "number" || !Number.isInteger(cursor)) return null;
  return {
    stage,
    sourceId: source.id,
    recordingId: recording.id,
    cursor: clampCursor(recording.id, cursor),
    secondRoot,
  };
}

export function readSession(): StoredSession {
  const raw = window.localStorage.getItem(SESSION_KEY);
  if (!raw) return SESSION_DEFAULT;
  const session = parseSession(raw);
  if (!session) {
    window.localStorage.removeItem(SESSION_KEY);
    return SESSION_DEFAULT;
  }
  return session;
}

export function writeSession(session: StoredSession): void {
  window.localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export function clearSession(): void {
  window.localStorage.removeItem(SESSION_KEY);
}

function parseSaved(raw: string): SavedJourney[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const journeys: SavedJourney[] = [];
  for (const entry of parsed) {
    if (typeof entry !== "object" || entry === null) return null;
    const candidate = entry as Record<string, unknown>;
    const source = SOURCES.find((value) => value.id === candidate.sourceId);
    const recording = RECORDINGS.find(
      (value) => value.id === candidate.recordingId,
    );
    const { id, cursor, savedAt } = candidate;
    if (!source || !recording) return null;
    if (typeof id !== "string" || id.length === 0) return null;
    if (typeof cursor !== "number" || !Number.isInteger(cursor)) return null;
    if (typeof savedAt !== "string" || Number.isNaN(Date.parse(savedAt)))
      return null;
    journeys.push({
      id,
      recordingId: recording.id,
      sourceId: source.id,
      cursor: clampCursor(recording.id, cursor),
      savedAt,
    });
  }
  return journeys;
}

/** Newest first, which is the order the list shows them in. */
export function readSaved(): SavedJourney[] {
  const raw = window.localStorage.getItem(SAVED_KEY);
  if (!raw) return [];
  const journeys = parseSaved(raw);
  if (!journeys) {
    window.localStorage.removeItem(SAVED_KEY);
    return [];
  }
  return [...journeys].sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/**
 * Saves a journey, replacing any earlier save of the same recording session:
 * stopping the same session twice is one journey, not two.
 */
export function appendSaved(journey: SavedJourney): SavedJourney[] {
  const kept = readSaved().filter((entry) => entry.id !== journey.id);
  const next = [journey, ...kept];
  window.localStorage.setItem(SAVED_KEY, JSON.stringify(next));
  return next;
}

export function removeSaved(id: string): SavedJourney[] {
  const next = readSaved().filter((entry) => entry.id !== id);
  window.localStorage.setItem(SAVED_KEY, JSON.stringify(next));
  return next;
}
