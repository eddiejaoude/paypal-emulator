import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { linesOutsideFences } from "../../scripts/check-docs.mjs";
import {
  ROOT,
  type CopyRule,
  copyLiterals,
  filesUnder,
  sourceLiterals,
} from "../support/copy-literals";
import { gitSandboxEnv } from "../support/git-sandbox";
import { ukSpellingsIn } from "../support/uk-spellings";

/**
 * The Voice rule's "US English everywhere", held over the source the way
 * tests/unit/copy-dashes.test.ts holds its dash rule (#689). #581 fixed
 * `favour` and `fulfilment` on the dispute surfaces it named, and the review
 * of that fix found the same spellings on the Webhooks page, in emulator
 * error messages, in the fixtures file a developer downloads and across the
 * docs: a sweep fixes what it looks at, and only a gate catches the next one.
 *
 * It reads every string literal, template text and JSX text under `app/`,
 * `lib/`, `components/` and `scripts/` (tests/support/copy-literals.ts, the
 * dash gate's walk), the prose of every docs page, and the prose of every
 * tracked Markdown file in the repository root (README, CONTRIBUTING, DEMO
 * and the rest, #744). Code comments are exempt by the rule, and so are a
 * page's fenced code blocks: they are code a reader copies, and their
 * comments are code comments.
 *
 * The words are tests/support/uk-spellings.ts, the same list the dispute
 * row's DOM check reads (#562), so the two checks keep one convention.
 */

const HAS_UK_SPELLING: CopyRule = {
  test: (text) => ukSpellingsIn(text).length > 0,
};

/** One UK spelling, where it is, and what replaces it. */
interface Finding {
  file: string;
  line: number;
  word: string;
  us: string;
}

/** Every UK spelling in a docs page's or Markdown file's prose, fenced code left out. */
function docFindings(file: string, source: string): Finding[] {
  return linesOutsideFences(source).flatMap((text: string, index: number) =>
    ukSpellingsIn(text).map(({ word, us }) => ({
      file,
      line: index + 1,
      word,
      us,
    })),
  );
}

/**
 * The Markdown files tracked in the repository root (#744), plus the
 * contributor reference under `docs/` that CONTRIBUTING.md hands its long
 * sections to (#871), read through `git ls-files` so a developer's untracked
 * notes beside them are not audited, on the scrubbed environment so a hook's
 * inherited `GIT_DIR` or `GIT_INDEX_FILE` cannot point it at another index
 * (tests/support/git-sandbox.ts, #233). The `:(glob)` magic is what keeps it
 * to those places: a plain `*.md` pathspec lets `*` match across `/`, which
 * also returns the Markdown under `.github/`, `examples/` and `lib/` that the
 * issue scoped out. A file deleted but not yet staged is still tracked, so it
 * is skipped rather than read.
 */
function rootMarkdown(): string[] {
  const pathspecs = ["--", ":(glob)*.md", ":(glob)docs/**/*.md"];
  return execFileSync("git", ["ls-files", "-z", ...pathspecs], {
    cwd: ROOT,
    encoding: "utf8",
    env: gitSandboxEnv(),
  })
    .split("\0")
    .filter(Boolean)
    .filter(
      (path) =>
        statSync(join(ROOT, path), { throwIfNoEntry: false })?.isFile() ??
        false,
    );
}

/**
 * Words another open issue owns, so this gate does not settle them first.
 * Each entry must still match a finding: the test below fails once the owning
 * change lands, which is the prompt to delete the entry (and so put the word
 * under this gate) rather than let the table outlive its reason.
 */
const OWNED_ELSEWHERE: ReadonlyArray<{ uk: RegExp; reason: string }> = [
  {
    uk: /^behaviour(s|al)?$/i,
    reason:
      "#489 settles `behaviour`, including its open question about test " +
      "titles, and brings it under this gate when it lands",
  },
];

describe("US spelling in copy (#689)", () => {
  it.each([
    ["a quoted string", `const a = "PayPal Emulator's tracked catalogue";`],
    ["a template's static text", "const b = `honour ${retry} and retry`;"],
    ["JSX text", "const c = <p>how you will recognise it</p>;"],
    ["a sentence-case label", `const d = { label: "Unauthorised" };`],
    ["a prefixed form", `const e = "deserialisation failed";`],
    ["the banned cancel form", `const f = "Cancelling changes nothing";`],
    ["a word in capitals for emphasis", `const g = "failed DESERIALISATION";`],
  ])("finds a UK spelling in %s", (_kind, source) => {
    expect(copyLiterals("probe.tsx", source, HAS_UK_SPELLING)).toHaveLength(1);
  });

  it.each([
    ["a code comment", `// the catalogue, honoured\nconst a = 1;`],
    ["a JSX comment", `const b = <p>{/* catalogue */}fine</p>;`],
    ["a regular expression", `const c = /catalogue/;`],
    ["PayPal's reason value", `const d = { value: "UNAUTHORISED" };`],
    ["PayPal's outcome value", `const e = "RESOLVED_BUYER_FAVOUR";`],
    ["the allowed cancel forms", `const f = "Cancelled; see cancellation";`],
    ["words that only end in -our", `const g = "your four hours";`],
  ])("leaves %s alone", (_kind, source) => {
    expect(copyLiterals("probe.tsx", source, HAS_UK_SPELLING)).toEqual([]);
  });

  it.each([
    ["Unauthorised transaction", "Unauthorized"],
    ["failed DESERIALISATION", "DESERIALIZATION"],
    ["Retry-After is honoured", "honored"],
    ["the event catalogued", "cataloged"],
    ["don't fulfil, notify", "fulfill"],
    ["two instalments", "installments"],
    ["Cancelling changes nothing", "Canceling"],
    ["a greyed button", "grayed"],
    ["a licenced seller", "licensed"],
    ["paid by cheque", "check"],
  ])("suggests the US word for %j", (text, us) => {
    expect(ukSpellingsIn(text).map((found) => found.us)).toEqual([us]);
  });

  it("reads docs prose and skips fenced code", () => {
    const page = [
      "Retry-After is honoured.",
      "```ts",
      "// the catalogue, honoured",
      "```",
      "The `UNAUTHORISED` reason.",
    ].join("\n");
    expect(docFindings("page.mdx", page)).toEqual([
      { file: "page.mdx", line: 1, word: "honoured", us: "honored" },
    ]);
  });

  const markdown = rootMarkdown();

  it("reads the tracked Markdown in the repository root", () => {
    expect(markdown).toEqual(
      expect.arrayContaining(["CONTRIBUTING.md", "DEMO.md", "README.md"]),
    );
  });

  const findings: Finding[] = [
    ...sourceLiterals(HAS_UK_SPELLING).flatMap(({ file, line, text }) =>
      ukSpellingsIn(text).map(({ word, us }) => ({ file, line, word, us })),
    ),
    ...filesUnder(join(ROOT, "app", "docs"), /\.mdx$/).flatMap((path) =>
      docFindings(relative(ROOT, path), readFileSync(path, "utf8")),
    ),
    ...markdown.flatMap((path) =>
      docFindings(path, readFileSync(join(ROOT, path), "utf8")),
    ),
  ];

  it("has no UK spelling in a string under app, lib, components or scripts, or in docs or root Markdown prose", () => {
    const offenders = findings
      .filter(
        (finding) => !OWNED_ELSEWHERE.some(({ uk }) => uk.test(finding.word)),
      )
      .map(({ file, line, word, us }) => `  ${file}:${line}  ${word} (${us})`);
    expect(
      offenders,
      `Use the US spelling in parentheses:\n${offenders.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps no exception the owning change has already landed", () => {
    const stale = OWNED_ELSEWHERE.filter(
      ({ uk }) => !findings.some((finding) => uk.test(finding.word)),
    ).map(({ uk, reason }) => `  ${uk.source} (${reason})`);
    expect(
      stale,
      `No string spells these the UK way any more; delete the entry from ` +
        `OWNED_ELSEWHERE:\n${stale.join("\n")}`,
    ).toEqual([]);
  });
});
