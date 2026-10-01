import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * The Voice rule, held over the source rather than over the surfaces that
 * happen to have a test: "Never use an em dash or an en dash in anything a
 * user reads", and a developer is the user of every string under `app/`,
 * `lib/` and `components/` (#485). About five hundred string literals carried
 * one before this gate; each sweep before it fixed the surfaces it was looking
 * at and the next string arrived somewhere else.
 *
 * It reads the AST, not the text, for two reasons. Code comments are exempt
 * by the rule, deliberately, and only a parser can tell a comment from a
 * string on the same line. And a literal can carry the dash as an escape
 * (`\u2014`, `\u2013`): the coverage gate's own printed strings did until
 * #441, which is why a grep of the source undercounted them. A literal's
 * VALUE is what is checked, so the escape and the character are one case.
 *
 * What counts as a literal: a quoted string, a template's static text, and
 * JSX text. A regular expression is a pattern, not copy, so it is not read.
 */

/** The two dashes the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

const ROOT = join(__dirname, "..", "..");
const ROOTS = ["app", "lib", "components"];
const SOURCE = /\.(?:ts|tsx|mts|js|jsx|mjs)$/;

/** One string a reader sees, where it is, and what it says. */
interface Literal {
  file: string;
  line: number;
  text: string;
}

/** Every literal in `source` whose value carries a dash. */
function dashedLiterals(file: string, source: string): Literal[] {
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    kind,
  );
  const found: Literal[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isStringLiteralLike(node) ||
        ts.isTemplateLiteralToken(node) ||
        ts.isJsxText(node)) &&
      DASH.test(node.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push({ file, line: line + 1, text: node.text.trim() });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (SOURCE.test(entry)) out.push(full);
  }
  return out;
}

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
  ...[
    "components/dashboard/payments-client.tsx",
    "lib/mock.ts",
    "lib/emulator/handlers/subscriptions.ts",
  ].map((file) => ({
    file,
    reason: "#482 (PR #645) rewrites this file's copy",
  })),
  ...[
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
  })),
];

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
    expect(dashedLiterals("probe.tsx", source).map(({ line }) => line)).toEqual(
      [1, 2, 3, 4],
    );
  });

  it("leaves comments and regular expressions alone", () => {
    const em = "\u2014";
    const source = [
      `// a comment ${em} exempt by the rule`,
      `/** a doc comment ${em} also exempt */`,
      `const pattern = /[${em}]/;`,
      `const d = <p>{/* JSX comment ${em} */}fine</p>;`,
    ].join("\n");
    expect(dashedLiterals("probe.tsx", source)).toEqual([]);
  });

  const literals = ROOTS.flatMap((root) =>
    sourceFiles(join(ROOT, root)).flatMap((path) =>
      dashedLiterals(relative(ROOT, path), readFileSync(path, "utf8")),
    ),
  );

  it("has no dash in a string under app, lib or components", () => {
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
