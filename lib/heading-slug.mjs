/**
 * A heading's anchor slug, GitHub style: drop inline markup, lowercase, drop
 * punctuation, spaces to hyphens.
 *
 * One rule with two callers that must agree (#677): `scripts/check-docs.mjs`
 * slugs a heading's Markdown source to decide whether a `#anchor` link
 * resolves, and `mdx-components.tsx` slugs the rendered heading's text to
 * give the /docs heading the `id` that link lands on. Rendered text is the
 * source with its markup already gone, so the markup steps are a no-op there
 * and both sides produce the same slug. `components/docs/feature-matrix.tsx`
 * uses it too for the ids of the area headings it renders itself.
 *
 * `.mjs` with JSDoc rather than `.ts` because the docs gate runs under plain
 * `node`, which this file has to load without a build step.
 *
 * @param {string} heading
 * @returns {string}
 */
export function headingSlug(heading) {
  return heading
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\w\- ]+/g, "")
    .replace(/ +/g, "-");
}
