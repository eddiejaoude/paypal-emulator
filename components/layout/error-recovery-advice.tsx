/**
 * The recovery advice the error boundaries share (#845), in one module so the
 * root boundary (app/error.tsx) and the last-resort one (app/global-error.tsx)
 * cannot drift apart on the one instruction that deletes data.
 *
 * Neither may say "delete .paypal-emulator/": that directory also holds state.json,
 * every stored sandbox credential, and every other environment's database,
 * including subscribers that only ever arrived by webhook and cannot be
 * fetched again. What they name instead is one environment's files, as
 * lib/db.ts lays them out (`envDbFile`): `offline.db`, or one
 * `sandbox.<profileId>.db` per stored profile, each with the `-wal` and `-shm`
 * sidecars that must go with it, because a WAL left behind still holds rows.
 *
 * No styling of its own: app/global-error.tsx renders outside globals.css,
 * so a Tailwind class here would name a rule that is not there.
 */

/**
 * Said by every boundary that mentions deleting data, so none of them can
 * point at a deletion without saying what the whole directory takes with it.
 */
export const CREDENTIALS_WARNING =
  "Deleting the whole data directory also deletes your stored sandbox credentials.";

/**
 * A file name the developer has to type, kept on one line: wrapped, the
 * sandbox name broke as `sandbox.` / `<profile id>.db`. An inline style for
 * the reason in the module comment.
 */
const FILE_NAME = { whiteSpace: "nowrap" } as const;

/**
 * The file-level step, as a sentence that follows "If it still fails, ".
 * Used where Settings cannot be relied on to open: the root boundary also
 * catches the dashboard layout's own database reads, and Settings mounts
 * that layout.
 */
export function DatabaseFilesAdvice() {
  return (
    <>
      stop PayPal Emulator again and delete only the current environment&apos;s
      database files from PayPal Emulator&apos;s data directory (
      <code>.paypal-emulator/</code> by default, or the directory{" "}
      <code>PAYPAL_EMULATOR_DATA_DIR</code> points at):{" "}
      <code style={FILE_NAME}>offline.db</code> for the local emulator, or{" "}
      <code style={FILE_NAME}>sandbox.&lt;profile id&gt;.db</code> for a sandbox
      app, together with the <code>-wal</code> and <code>-shm</code> files
      beside it. That clears the environment&apos;s synced data, webhook events
      and subscribers, and keeps your sandbox apps.
    </>
  );
}
