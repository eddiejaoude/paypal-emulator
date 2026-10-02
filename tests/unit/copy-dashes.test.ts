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
 *
 * `scripts/` and `vitest.config.ts` are read too (#460): they are what
 * `.husky/pre-push` runs, which is CI of record here (#170), so their
 * refusals, tables and usage text are copy a developer reads. Two of those
 * scripts write generated files, so a dash there was committed as well as
 * printed.
 *
 * `eslint.config.mjs` and `paypal.catalog.ts` join them (#678): the lint
 * config's messages print on every failing `npm run lint`, and the catalog's
 * plan names reach PayPal through `npm run catalog apply` and show on the
 * catalog dashboard. Three more kinds of file a developer reads are not JS,
 * so the AST cannot read them: the git hooks under `.husky/` (the pre-push
 * one is CI of record), the YAML under `.github/` (the issue chooser's
 * contact links) and `package.json` (its description, shown by npm and
 * GitHub). Those get a text check that keeps the same exemption: a
 * whole-line `#` comment in a hook or YAML file, and a `"//..."` key in
 * `package.json`, which is a comment by convention.
 */

/** The two dashes the Voice rule forbids in copy. */
const DASH = /[\u2014\u2013]/;

const ROOT = join(__dirname, "..", "..");
const ROOTS = ["app", "lib", "components", "scripts"];
/** Root files that print copy, read alongside the directories above. */
const ROOT_FILES = [
  "vitest.config.ts",
  "eslint.config.mjs",
  "paypal.catalog.ts",
];
const SOURCE = /\.(?:ts|tsx|mts|js|jsx|mjs|cjs)$/;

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

/**
 * Every non-comment line of a shell hook or a YAML file that carries a dash.
 * Only a whole-line `#` comment is exempt: a `#` later on the line is too
 * often part of the code (`$#`, a URL fragment) to cut the line there.
 *
 * Known gap: inside a YAML block scalar (`run: |` in a workflow, `value: |`
 * or `description: |` in a form-style issue template) a whole-line `#` is
 * content, not a comment, so a dashed markdown heading there is exempted and
 * gets through. No `.github` YAML has such a line today. Whoever adds a
 * form-style template under `.github/ISSUE_TEMPLATE/` (#745) should read the
 * YAML with a parser instead, as `dashedJsonValues` does for JSON.
 */
function dashedLines(file: string, source: string): Literal[] {
  return source
    .split("\n")
    .flatMap((text, i) =>
      !text.trimStart().startsWith("#") && DASH.test(text)
        ? [{ file, line: i + 1, text: text.trim() }]
        : [],
    );
}

/**
 * Every string value in a JSON document that carries a dash, named by its
 * key path. A key starting with `//` is a comment by convention, so its value
 * is skipped.
 */
function dashedJsonValues(file: string, source: string): Literal[] {
  const lines = source.split("\n");
  const found: Literal[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === "string") {
      if (!DASH.test(value)) return;
      // 0 when the file escapes the dash and so never holds it verbatim.
      const quoted = JSON.stringify(value);
      const line = lines.findIndex((text) => text.includes(quoted)) + 1;
      found.push({ file, line, text: `${path}: ${value}` });
    } else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        if (!key.startsWith("//")) visit(inner, path ? `${path}.${key}` : key);
      }
    }
  };
  visit(JSON.parse(source), "");
  return found;
}

/**
 * The git hooks: the files directly under `.husky/`. Not its `_/` directory,
 * which an older husky install leaves behind untracked in some checkouts.
 */
function hookFiles(): string[] {
  return readdirSync(join(ROOT, ".husky"), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(ROOT, ".husky", entry.name));
}

/** Every YAML file under `.github/`. */
function githubYamlFiles(): string[] {
  return readdirSync(join(ROOT, ".github"), {
    recursive: true,
    encoding: "utf8",
  })
    .filter((entry) => /\.ya?ml$/.test(entry))
    .map((entry) => join(ROOT, ".github", entry));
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

  it("reads every non-comment line of a hook or YAML file, and no comment line", () => {
    const em = "\u2014";
    const en = "\u2013";
    const source = [
      `# a comment ${em} exempt by the rule`,
      `\t\t# an indented comment ${en} exempt too`,
      `printf 'Nothing to prove ${em} allowing the push.\\n'`,
      `    about: Report it privately ${en} see SECURITY.md.`,
      `echo "$#" # a trailing comment ${em} is still on a code line`,
      "echo fine",
    ].join("\n");
    expect(dashedLines("probe", source).map(({ line }) => line)).toEqual([
      3, 4, 5,
    ]);
  });

  it("reads every JSON string value at any depth, and skips a // key", () => {
    const em = "\u2014";
    const source = JSON.stringify(
      {
        description: `Dashboard ${em} inspect orders`,
        scripts: { lint: "eslint", build: `next build ${em} fast` },
        files: ["a", `b ${em} c`],
        "//policy": `a comment ${em} by convention`,
        "//nested": { inner: `also ${em} a comment` },
        version: "0.1.0",
      },
      null,
      2,
    );
    expect(dashedJsonValues("probe.json", source)).toEqual([
      {
        file: "probe.json",
        line: 2,
        text: `description: Dashboard ${em} inspect orders`,
      },
      {
        file: "probe.json",
        line: 5,
        text: `scripts.build: next build ${em} fast`,
      },
      { file: "probe.json", line: 9, text: `files.1: b ${em} c` },
    ]);
  });

  const literals = [
    ...[
      ...ROOTS.flatMap((root) => sourceFiles(join(ROOT, root))),
      ...ROOT_FILES.map((file) => join(ROOT, file)),
    ].flatMap((path) =>
      dashedLiterals(relative(ROOT, path), readFileSync(path, "utf8")),
    ),
    ...[...hookFiles(), ...githubYamlFiles()].flatMap((path) =>
      dashedLines(relative(ROOT, path), readFileSync(path, "utf8")),
    ),
    ...dashedJsonValues(
      "package.json",
      readFileSync(join(ROOT, "package.json"), "utf8"),
    ),
  ];

  it("has no dash in copy: app, lib, components, scripts, root configs, hooks, .github YAML, package.json", () => {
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
