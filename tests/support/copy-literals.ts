import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

/**
 * Every string a developer reads in PayPal Emulator's source, for the Voice rule's
 * source gates: no dash (tests/unit/copy-dashes.test.ts, #485) and US
 * spelling (tests/unit/copy-spelling.test.ts, #689). A developer is the user
 * of every string under `app/`, `lib/` and `components/`.
 *
 * It reads the AST, not the text, for two reasons. Code comments are exempt
 * by the rule, deliberately, and only a parser can tell a comment from a
 * string on the same line. And a literal can carry a character as an escape
 * (`\u2014`): the coverage gate's own printed strings did until #441, which
 * is why a grep of the source undercounted them. A literal's VALUE is what is
 * checked, so the escape and the character are one case.
 *
 * What counts as a literal: a quoted string, a template's static text, and
 * JSX text. A regular expression is a pattern, not copy, so it is not read.
 *
 * `scripts/` and `vitest.config.mts` are read too (#460): they are what
 * `.husky/pre-push` runs, which is CI of record here (#170), so their
 * refusals, tables and usage text are copy a developer reads. Two of those
 * scripts write generated files, so a string there was committed as well as
 * printed.
 *
 * `eslint.config.mjs` and `paypal.catalog.ts` join them (#678): the lint
 * config's messages print on every failing `npm run lint`, and the catalog's
 * plan names reach PayPal through `npm run catalog apply` and show on the
 * catalog dashboard.
 */

export const ROOT = join(__dirname, "..", "..");
const ROOTS = ["app", "lib", "components", "scripts"];
/** Root files that print copy, read alongside the directories above. */
const ROOT_FILES = [
  "vitest.config.mts",
  "eslint.config.mjs",
  "paypal.catalog.ts",
];
const SOURCE = /\.(?:ts|tsx|mts|js|jsx|mjs|cjs)$/;

/** One string a reader sees, where it is, and what it says. */
export interface Literal {
  file: string;
  line: number;
  text: string;
}

/**
 * What a gate looks for in a literal's value. A non-global `RegExp` is one;
 * a gate whose rule is not a single pattern passes its own `test`.
 */
export interface CopyRule {
  test(text: string): boolean;
}

/** Every literal in `source` whose value breaks `rule`. */
export function copyLiterals(
  file: string,
  source: string,
  rule: CopyRule,
): Literal[] {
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
      rule.test(node.text)
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      found.push({ file, line: line + 1, text: node.text.trim() });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** Every file under `dir` whose name matches `name`, skipping dot dirs. */
export function filesUnder(dir: string, name: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...filesUnder(full, name));
    else if (name.test(entry)) out.push(full);
  }
  return out;
}

/** Every literal breaking `rule` across the source the gates read. */
export function sourceLiterals(rule: CopyRule): Literal[] {
  return [
    ...ROOTS.flatMap((root) => filesUnder(join(ROOT, root), SOURCE)),
    ...ROOT_FILES.map((file) => join(ROOT, file)),
  ].flatMap((path) =>
    copyLiterals(relative(ROOT, path), readFileSync(path, "utf8"), rule),
  );
}
