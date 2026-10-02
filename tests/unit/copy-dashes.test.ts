import { describe, expect, it } from "vitest";
import {
  type Literal,
  copyLiterals,
  sourceLiterals,
} from "../support/copy-literals";

/**
 * The Voice rule, held over the source rather than over the surfaces that
 * happen to have a test: "Never use an em dash or an en dash in anything a
 * user reads", and a developer is the user of every string under `app/`,
 * `lib/` and `components/` (#485). About five hundred string literals carried
 * one before this gate; each sweep before it fixed the surfaces it was looking
 * at and the next string arrived somewhere else.
 *
 * What it reads, and why the AST rather than the text, is
 * tests/support/copy-literals.ts, shared with the US spelling gate (#689).
 */

/** The two dashes the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

/**
 * Literals another open pull request already rewrites, so this one does not
 * take the same lines out from under it. Each entry must still match a
 * literal: the test below fails once the owning change lands, which is the
 * prompt to delete the entry rather than let the table outlive its reason.
 *
 * `text` narrows an entry to literals with exactly that value; without it the
 * whole file is covered.
 */
const OWNED_ELSEWHERE: ReadonlyArray<{
  file: string;
  text?: string;
  reason: string;
}> = [
  "app/dashboard/customers/page.tsx",
  "app/dashboard/logs/page.tsx",
  "app/dashboard/page.tsx",
  "app/dashboard/payouts/[id]/page.tsx",
  "app/dashboard/settings/page.tsx",
  "components/dashboard/handler-coverage.tsx",
  "components/dashboard/settings-credentials.tsx",
  "lib/format.ts",
].map((file) => ({
  file,
  text: "\u2014",
  reason: "#578 (PR #597) gives this empty value a word",
}));

function ownedElsewhere(literal: Literal): boolean {
  return OWNED_ELSEWHERE.some(
    (entry) =>
      entry.file === literal.file &&
      (entry.text === undefined || entry.text === literal.text),
  );
}

describe("dashes in copy (#485)", () => {
  it("finds a dash written as the character, as either escape, and in every literal kind", () => {
    // Built from escapes so this file carries no dash of its own.
    const em = "\u2014";
    const en = "\u2013";
    const source = [
      `const a = "Saved ${em} reload";`,
      `const b = 'Saved \\u2014 reload';`,
      "const c = `Page ${n} \\u2013 ${m}`;",
      `const d = <p>Saved ${en} reload</p>;`,
    ].join("\n");
    expect(
      copyLiterals("probe.tsx", source, DASH).map(({ line }) => line),
    ).toEqual([1, 2, 3, 4]);
  });

  it("leaves comments and regular expressions alone", () => {
    const em = "\u2014";
    const source = [
      `// a comment ${em} exempt by the rule`,
      `/** a doc comment ${em} also exempt */`,
      `const pattern = /[${em}]/;`,
      `const d = <p>{/* JSX comment ${em} */}fine</p>;`,
    ].join("\n");
    expect(copyLiterals("probe.tsx", source, DASH)).toEqual([]);
  });

  const literals = sourceLiterals(DASH);

  it("has no dash in a string under app, lib, components or scripts", () => {
    const offenders = literals
      .filter((literal) => !ownedElsewhere(literal))
      .map(({ file, line, text }) => `  ${file}:${line}  ${text}`);
    expect(
      offenders,
      `Rewrite each with a colon, a full stop, or a word (and a word, not a ` +
        `dash, for an empty value):\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps no exception the owning change has already landed", () => {
    const stale = OWNED_ELSEWHERE.filter(
      (entry) =>
        !literals.some(
          (literal) =>
            literal.file === entry.file &&
            (entry.text === undefined || entry.text === literal.text),
        ),
    ).map(({ file, reason }) => `  ${file} (${reason})`);
    expect(
      stale,
      `These files no longer carry the dash the entry was for; delete the ` +
        `entry from OWNED_ELSEWHERE:\n${stale.join("\n")}`,
    ).toEqual([]);
  });
});
