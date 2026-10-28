import { execFileSync } from "node:child_process";

/**
 * Every static page route in app/ — the same walk `scripts/check-docs.mjs`
 * audits internal links against.
 *
 * Derived from the FILESYSTEM on purpose. e2e/a11y.spec.ts used to read its
 * routes off the rendered navigation, which looks derived and is not: a page
 * nothing in a nav links to was simply absent, and /dashboard/settings hangs
 * off the sidebar footer — so the audit reported a pass over "every route"
 * having never loaded the busiest page in PayPal Emulator, with a critical unlabelled
 * input sitting on it.
 *
 * Read through a child `node` rather than imported: Playwright compiles a
 * spec's imports to CJS, and that module is ESM with an `import.meta` CLI
 * guard, which is a SyntaxError under that compiler (measured). One 40ms
 * subprocess per worker is cheaper than a second copy of the walker that
 * could disagree with the auditor — and a list that disagrees with the app is
 * the whole bug this replaces.
 */
export function appPageRoutes(): string[] {
  const printed = execFileSync(
    process.execPath,
    [
      "-e",
      "import('./scripts/check-docs.mjs').then((m) => " +
        "console.log(m.staticPageRoutes(process.cwd()).join('\\n')))",
    ],
    { encoding: "utf8" },
  );
  const routes = printed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("/"));
  // An empty list is a vacuous pass, not a pass: `every page route has no
  // serious violations` would iterate nothing and report a clean audit of
  // the whole app. The guarantee belongs here rather than in the sibling
  // test that checks the list's shape, because "the audit covered
  // something" is what this helper promises — the same class of bug as the
  // `nav a` derivation it replaced, where a plausible list quietly left out
  // the page carrying the violation.
  if (routes.length === 0) {
    throw new Error(
      "appPageRoutes: staticPageRoutes() printed no page routes — " +
        `the walk over app/ returned nothing usable:\n${printed}`,
    );
  }
  return routes;
}
