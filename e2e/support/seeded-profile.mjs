/**
 * The identity of the credential profile every credentialed e2e server is
 * seeded with.
 *
 * It lives in its own module because two very different consumers have to
 * agree on it and neither can import the other: `reset-data-dir.mjs` WRITES
 * it into the throwaway `state.json` before a server boots, and the specs
 * READ it to predict per-profile artefacts.
 *
 * Predicting those artefacts is the point. Since #274 phase 3 the profile id
 * names files and lockfile slots — `sandbox.<id>.db` and `sandbox:<id>` — so a
 * spec that hard-coded `"e2e"` beside a seeder that hard-coded it separately
 * would keep passing after one of them changed, which is the failure this
 * module removes rather than the duplication.
 */

/** The seeded profile's id. Slug-shaped, lowercase: it becomes a filename. */
export const SEEDED_PROFILE_ID = "e2e";

/** How that profile is labelled in the switcher and the Settings card. */
export const SEEDED_PROFILE_LABEL = "E2E sandbox";
