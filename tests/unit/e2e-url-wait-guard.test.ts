/**
 * The lint guard that keeps soft navigations off the 5s `expect` budget
 * (#930, after #816).
 *
 * eslint.config.mjs refuses `expect(page).toHaveURL` as the statement right
 * after a click, tap or press in an e2e spec: that is the shape that held a
 * server round trip to a budget meant for DOM state. The waits that replace
 * it, and a URL asserted anywhere else, have to stay allowed, or the guard
 * would push specs toward a disable comment instead of the right wait. So
 * this lints small specs through the repository's real config and reads
 * which of them the rule names.
 */
import { resolve } from "node:path";
import { ESLint } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(__dirname, "../..");
const RULE = "no-restricted-syntax";
const PROBE_PATH = "e2e/guard-probe.spec.ts";
/**
 * The first `lintText` pays ESLint's cold start (config, plugins, parser),
 * measured at 6.0 s on a loaded machine (#1308): past vitest's 5 s per-test
 * default. The warm-up in `beforeAll` takes that cost under its own budget,
 * so every case below times the rule alone.
 */
const COLD_START_TIMEOUT_MS = 60_000;
/**
 * One instance for every probe: loading the flat config (eslint-config-next,
 * the TypeScript parser) is the slow part, `lintText` keeps no state between
 * calls, and its `filePath` still picks the config block per probe.
 */
const eslint = new ESLint({ cwd: ROOT });

/** The rule's findings for `body` linted as if it were the file at `path`. */
async function guardFindings(
  body: string,
  path = PROBE_PATH,
): Promise<number[]> {
  const source = `import { test, expect } from "./support/coverage-fixture";
import {
  expectSameDocumentURL,
  waitForSoftNavigation,
} from "./support/navigation";

test("probe", async ({ page }) => {
${body}
});
`;
  const results = await eslint.lintText(source, {
    filePath: resolve(ROOT, path),
  });
  // One linted file, or an "allowed" below would pass on nothing linted.
  expect(results).toHaveLength(1);
  expect(results[0]?.messages.some((m) => m.fatal)).toBe(false);
  return results
    .flatMap((result) => result.messages)
    .filter((message) => message.ruleId === RULE)
    .map((message) => message.line);
}

describe("the e2e soft-navigation guard", () => {
  beforeAll(async () => {
    await eslint.lintText("export {};\n", {
      filePath: resolve(ROOT, PROBE_PATH),
    });
  }, COLD_START_TIMEOUT_MS);

  it.each([
    ["a click", `await page.getByRole("link").click();`],
    ["a tap", `await page.getByRole("link").tap();`],
    ["a locator press", `await page.getByRole("link").press("Enter");`],
    ["a keyboard press", `await page.keyboard.press("Enter");`],
  ])("refuses toHaveURL straight after %s", async (_name, action) => {
    const findings = await guardFindings(
      `  ${action}\n  await expect(page).toHaveURL(/\\/dashboard$/);`,
    );
    // Line 8 is the action, line 9 the assertion it names.
    expect(findings).toEqual([9]);
  });

  it("refuses it inside a retry block as well", async () => {
    const findings = await guardFindings(
      `  await expect(async () => {
    await page.keyboard.press("w");
    await expect(page).toHaveURL(/w/, { timeout: 1_000 });
  }).toPass();`,
    );
    expect(findings).toEqual([10]);
  });

  it.each([
    [
      "waitForSoftNavigation after a click",
      `  await page.getByRole("link").click();
  await waitForSoftNavigation(page, /\\/dashboard$/);`,
    ],
    [
      "expectSameDocumentURL after a click",
      `  await page.getByRole("tab").click();
  await expectSameDocumentURL(page, "/dashboard/sandbox?tab=webhooks");`,
    ],
    [
      "toHaveURL after a goto",
      `  await page.goto("/dashboard");
  await expect(page).toHaveURL(/\\/dashboard$/);`,
    ],
    [
      "toHaveURL with a DOM assertion between it and the click",
      `  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(/\\/dashboard\\/payments/);`,
    ],
    [
      "a click followed by a non-URL assertion",
      `  await page.getByRole("button").click();
  await expect(page.getByRole("status")).toHaveText("Saved");`,
    ],
  ])("allows %s", async (_name, body) => {
    expect(await guardFindings(body)).toEqual([]);
  });

  it("stays out of files that are not e2e specs", async () => {
    const findings = await guardFindings(
      `  await page.getByRole("link").click();
  await expect(page).toHaveURL(/\\/dashboard$/);`,
      "tests/unit/guard-probe.test.ts",
    );
    expect(findings).toEqual([]);
  });
});
