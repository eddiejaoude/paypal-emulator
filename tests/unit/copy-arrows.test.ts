import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { type Literal, ROOT, filesUnder } from "../support/copy-literals";

/**
 * Arrows are drawn, not read (#866). A glyph inside a link or a button is
 * part of its accessible name, so a screen reader said "Open the dashboard
 * right arrow", "left arrow Prev", and the Overview's three identical "View
 * all right arrow" links could not be told apart in a links list. The fix
 * everywhere is the explorer's: the glyph in an `aria-hidden` span, and the
 * words, when the arrow MEANS something, in `sr-only` text beside it.
 *
 * What this gate reads, through the TypeScript AST like the other copy gates
 * (tests/support/copy-literals.ts): every `.tsx` file under `app/` and
 * `components/`, and in each, an arrow that ends up in a control's name.
 * That is JSX text, or a string in a JSX child expression (the ternary that
 * picks a label, a template that appends one), inside an `<a>`, `<button>`,
 * `<summary>`, `<label>` or `<option>`, or a component named `Link` or
 * `Button` or ending in either (`ButtonLink`, `PagerLink`); and any
 * `aria-label`, which is a name wherever it sits. Inside an element whose
 * `aria-hidden` is true it is decoration and passes.
 *
 * What it does not read, on purpose: an arrow in prose outside a control.
 * "Testing Tools → Sandbox Accounts" names a path through PayPal's menus,
 * and the arrow there is the meaning, read as it is written. And a label
 * built somewhere else and passed in as a value is not visible to a static
 * read; the e2e and component tests that select controls by exact name
 * catch those.
 */

/** The arrow glyphs a control's name must not carry: ←, → and ↗. */
const ARROW = /[\u2190\u2192\u2197]/;

/** Tags whose content is a control's accessible name. */
const CONTROL = /(^|\.)(a|button|summary|label|option|\w*Link|\w*Button)$/;

function attribute(
  element: ts.JsxOpeningLikeElement,
  name: string,
): ts.JsxAttribute | undefined {
  return element.attributes.properties.find(
    (property): property is ts.JsxAttribute =>
      ts.isJsxAttribute(property) && property.name.getText() === name,
  );
}

/** `aria-hidden`, `aria-hidden="true"` and `aria-hidden={true}` hide; nothing else does. */
function hides(element: ts.JsxOpeningLikeElement): boolean {
  const hidden = attribute(element, "aria-hidden");
  if (!hidden) return false;
  const value = hidden.initializer;
  if (value === undefined) return true;
  if (ts.isStringLiteral(value)) return value.text === "true";
  return (
    ts.isJsxExpression(value) &&
    value.expression?.kind === ts.SyntaxKind.TrueKeyword
  );
}

/** The JSX elements around `node`, innermost first. */
function enclosingElements(node: ts.Node): ts.JsxOpeningLikeElement[] {
  const found: ts.JsxOpeningLikeElement[] = [];
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isJsxElement(at)) found.push(at.openingElement);
    else if (ts.isJsxSelfClosingElement(at)) found.push(at);
  }
  return found;
}

/** Whether `node` sits in a JSX child position, not in an attribute. */
function inJsxChild(node: ts.Node): boolean {
  for (let at = node.parent; at; at = at.parent) {
    if (ts.isJsxAttribute(at)) return false;
    if (ts.isJsxExpression(at)) {
      return ts.isJsxElement(at.parent) || ts.isJsxFragment(at.parent);
    }
    if (ts.isJsxElement(at) || ts.isJsxFragment(at)) return false;
  }
  return false;
}

/** Every arrow `source` puts into a control's accessible name. */
export function arrowsInNames(file: string, source: string): Literal[] {
  const sf = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const found: Literal[] = [];
  const report = (node: ts.Node, text: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    found.push({ file, line: line + 1, text: text.trim() });
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isJsxAttribute(node) &&
      node.name.getText() === "aria-label" &&
      node.initializer &&
      ARROW.test(node.initializer.getText(sf)) &&
      !enclosingElements(node).some(hides)
    ) {
      report(node, node.initializer.getText(sf));
    }
    const text =
      ts.isJsxText(node) ||
      ((ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) &&
        inJsxChild(node));
    if (text && ARROW.test(node.text)) {
      const elements = enclosingElements(node);
      if (
        !elements.some(hides) &&
        elements.some((element) => CONTROL.test(element.tagName.getText(sf)))
      ) {
        report(node, node.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("arrows in control names (#866)", () => {
  // Each probe is one line, so the line a finding reports is its case.
  const lines = (source: string[]) =>
    arrowsInNames("probe.tsx", source.join("\n")).map(({ line }) => line);

  it("fails a seeded <Link>Docs →</Link>, and passes the same link with the arrow hidden", () => {
    expect(
      lines([
        "const a = <Link href='/docs'>Docs →</Link>;",
        "const b = <Link href='/docs'>Docs <span aria-hidden=\"true\">→</span></Link>;",
      ]),
    ).toEqual([1]);
  });

  it("reads every control and every arrow, and a ternary or template label", () => {
    expect(
      lines([
        "const a = <a href='/x'>← Back</a>;",
        "const b = <button type='button'>Next →</button>;",
        "const c = <ButtonLink href='/x'>Approve change →</ButtonLink>;",
        "const d = <PagerLink href='/x'>← Prev</PagerLink>;",
        "const e = <Link href='/x'>{ok ? 'Capture →' : 'Authorize'}</Link>;",
        "const f = <Link href='/x'>{`${id} →`}</Link>;",
        "const g = <a href='/x' target='_blank'>Reference ↗</a>;",
        "const h = <Link href='/x'><span className='x'>Settings →</span></Link>;",
        "const i = <nav aria-label='Pages → next'>x</nav>;",
      ]),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("passes aria-hidden in all three spellings, and fails aria-hidden false", () => {
    expect(
      lines([
        "const a = <Link href='/x'>Next <span aria-hidden>→</span></Link>;",
        "const b = <Link href='/x'>Next <span aria-hidden=\"true\">→</span></Link>;",
        "const c = <Link href='/x'>Next <span aria-hidden={true}>→</span></Link>;",
        "const d = <Link href='/x'>Next <span aria-hidden=\"false\">→</span></Link>;",
        "const e = <Link href='/x'>Next <span aria-hidden={false}>→</span></Link>;",
      ]),
    ).toEqual([4, 5]);
  });

  it("leaves prose, attributes other than aria-label, comments and non-JSX strings alone", () => {
    expect(
      lines([
        "const a = <p>Open Testing Tools → Sandbox Accounts.</p>;",
        "const b = <Link href='/x' title='PENDING → PAID'>Process</Link>;",
        "const c = <Link href='/x'>{/* next → */}Next</Link>;",
        "const d = 'PENDING → PROCESSING';",
        "const e = <Link href={`/x?from=→`}>Next</Link>;",
      ]),
    ).toEqual([]);
  });

  const offenders = ["app", "components"]
    .flatMap((root) => filesUnder(join(ROOT, root), /\.tsx$/))
    .flatMap((path) =>
      arrowsInNames(relative(ROOT, path), readFileSync(path, "utf8")),
    )
    .map(({ file, line, text }) => `  ${file}:${line}  ${text}`);

  it("has no arrow in a control's name across app and components", () => {
    expect(
      offenders,
      `Put each arrow in <span aria-hidden="true">, and say what it means in ` +
        `sr-only text beside it when it means something (an external link: ` +
        `"(opens in a new tab)"):\n${offenders.join("\n")}`,
    ).toEqual([]);
  });
});
