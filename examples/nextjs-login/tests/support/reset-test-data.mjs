/**
 * Empty one of the e2e run's data directories before its server boots.
 *
 *   node tests/support/reset-test-data.mjs <absolute directory>
 *
 * Each webServer in playwright.config.ts wipes its own directory in its own
 * command, before it starts, because Playwright boots web servers before
 * globalSetup runs and deleting a SQLite file under a live connection breaks
 * every later write. playwright.config.ts names the directories; this file
 * only fences the delete: the target has to be a direct child of this
 * example's .data-test/, so a wrong argument cannot reach the developer's own
 * .data/ or PayPal Emulator's .paypal-emulator/.
 */
import { lstatSync, rmSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

/** The disposable root, gitignored beside the developer's own .data/. */
const TEST_DATA_ROOT = resolve(import.meta.dirname, "../../.data-test");

const target = process.argv[2] ?? "";
if (!isAbsolute(target) || dirname(resolve(target)) !== TEST_DATA_ROOT) {
  console.error(
    `reset-test-data: refusing ${JSON.stringify(target)}: only a directory directly inside ${TEST_DATA_ROOT} is reset.`,
  );
  process.exit(1);
}
for (const path of [TEST_DATA_ROOT, resolve(target)]) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    console.error(
      `reset-test-data: refusing ${path}: it is a symbolic link, so the delete would reach wherever it points.`,
    );
    process.exit(1);
  }
}
rmSync(resolve(target), { recursive: true, force: true });
