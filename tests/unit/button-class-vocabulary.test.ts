import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * #98's acceptance gate, measured rather than asserted by eye.
 *
 * A hand-written `className` on a raw `<button>` is a button weight that is
 * NOT in the shared vocabulary — the thing that let the same consequence
 * render as a bordered button in one row and an underlined link in the next.
 * `components/ui/` is where the vocabulary lives, so it is the one place a
 * class string is allowed to be written out; everywhere else asks
 * `components/ui/button.tsx` for a `variant`.
 *
 * The ceiling is deliberately above the current count: it is a ratchet on
 * NEW hand-rolled buttons, not a bug bounty on the ones that are left, which
 * the failure message names so the next reader knows exactly what is owed.
 */
const CEILING = 5;

const ROOT = join(__dirname, "..", "..");
const ROOTS = ["app", "components"];
/** Where the vocabulary itself lives — the one place class strings belong. */
const EXEMPT = join("components", "ui") + sep;

function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry.startsWith(".")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...tsxFiles(full));
    else if (entry.endsWith(".tsx")) out.push(full);
  }
  return out;
}

/** The `className={...}` / `className="..."` of one JSX opening tag, if any. */
function classNameOf(tag: string): string | null {
  const match = tag.match(
    /className=(?:\{`([\s\S]*?)`\}|"([^"]*)"|\{([\s\S]*?)\})(?=\s|$)/,
  );
  if (!match) return null;
  const raw = match[1] ?? match[2] ?? match[3] ?? "";
  return raw.split(/\s+/).filter(Boolean).join(" ");
}

/**
 * Every raw `<button>` opening tag in `source`, with its 1-based line. Brace
 * depth is tracked so a `className={cond ? "a" : "b"}` expression containing a
 * `>` does not end the tag early.
 */
function rawButtonTags(source: string): { line: number; tag: string }[] {
  const tags: { line: number; tag: string }[] = [];
  const opens = /<button(?=[\s/>])/g;
  let open: RegExpExecArray | null;
  while ((open = opens.exec(source))) {
    let depth = 0;
    let end = open.index;
    for (let i = open.index; i < source.length; i++) {
      const ch = source[i];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      else if (ch === ">" && depth === 0) {
        end = i;
        break;
      }
    }
    tags.push({
      line: source.slice(0, open.index).split("\n").length,
      tag: source.slice(open.index, end + 1),
    });
  }
  return tags;
}

describe("button class vocabulary (#98)", () => {
  const offenders = new Map<string, string[]>();
  let buttons = 0;

  for (const root of ROOTS) {
    for (const file of tsxFiles(join(ROOT, root))) {
      const rel = relative(ROOT, file);
      if (rel.startsWith(EXEMPT)) continue;
      const source = readFileSync(file, "utf8");
      for (const { line, tag } of rawButtonTags(source)) {
        buttons++;
        const className = classNameOf(tag);
        if (className === null) continue;
        const at = `${rel}:${line}`;
        offenders.set(className, [...(offenders.get(className) ?? []), at]);
      }
    }
  }

  it(`has at most ${CEILING} distinct button class strings outside components/ui`, () => {
    const report = [...offenders.entries()]
      .sort((a, b) => b[1].length - a[1].length)
      .map(([cls, at]) => `  ${at.length}× ${at.join(", ")}\n    ${cls}`)
      .join("\n");
    expect(
      offenders.size,
      `${offenders.size} distinct class strings on ${buttons} raw <button> elements ` +
        `outside components/ui (ceiling ${CEILING}). Use <Button variant> from ` +
        `components/ui/button.tsx instead:\n${report}`,
    ).toBeLessThanOrEqual(CEILING);
  });

  it("finds the buttons at all — the scan is what the ceiling rests on", () => {
    // A regex that silently matched nothing would make the gate above pass
    // for the wrong reason, forever.
    expect(buttons).toBeGreaterThan(0);
  });
});
