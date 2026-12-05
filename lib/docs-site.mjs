/**
 * The public docs site: the landing page and /docs, exported as static files
 * for GitHub Pages (#1434).
 *
 * `scripts/docs-export.mjs` builds it from a copy of the tree that keeps only
 * PUBLISHED_APP_ENTRIES under app/, with PAYPAL_EMULATOR_DOCS_SITE_URL set.
 * That variable is what switches `next.config.ts` to a static export under
 * the site's base path, and what tells the pages they are on the public site,
 * where every route of the local app (the dashboard, setup, the approval
 * page) does not exist. Unset, which is every local run of PayPal Emulator,
 * nothing here changes anything.
 *
 * `.mjs` with JSDoc rather than `.ts`, like lib/heading-slug.mjs, because the
 * export script runs under plain `node` and needs the same answers the pages
 * render with.
 */

/**
 * The entries directly under app/ that the docs site is built from. Every
 * other route stays out, so a route added to the local app can never break
 * the export: it is simply not part of it.
 *
 * @type {readonly string[]}
 */
export const PUBLISHED_APP_ENTRIES = Object.freeze([
  "docs",
  "error.tsx",
  "global-error.tsx",
  "globals.css",
  "icon.tsx",
  "layout.tsx",
  "not-found.tsx",
  "page.tsx",
  "robots.ts",
  "sitemap.ts",
]);

/**
 * @typedef {object} DocsSite
 * @property {string} url Absolute URL of the site root, ending in `/`.
 * @property {string} basePath The URL's path without its trailing slash: ""
 *   at a domain root, "/paypal-emulator" for a GitHub Pages project site.
 */

/**
 * The docs site a URL describes.
 *
 * @param {string} raw
 * @returns {DocsSite}
 */
export function docsSiteFromUrl(raw) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(raw);
  } catch (err) {
    throw new Error(`The docs site URL is not a URL: "${raw}"`, {
      cause: err,
    });
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(
      `The docs site URL must be http or https, not ${url.protocol} ("${raw}")`,
    );
  }
  if (url.search || url.hash) {
    throw new Error(
      `The docs site URL cannot carry a query or a fragment: "${raw}"`,
    );
  }
  const basePath = url.pathname.replace(/\/+$/, "");
  return { url: `${url.origin}${basePath}/`, basePath };
}

/**
 * The docs site this build is for, or null in the local app.
 *
 * Read on every call: check:docs (env-lazy) refuses a module that captures
 * an environment answer as it loads.
 *
 * @returns {DocsSite | null}
 */
export function docsSite() {
  const raw = process.env.PAYPAL_EMULATOR_DOCS_SITE_URL;
  return raw ? docsSiteFromUrl(raw) : null;
}

/**
 * Whether an app-absolute href (`/docs/modes#x`, `/dashboard?tab=y`) points
 * at a page the docs site publishes: the landing page or a docs page.
 *
 * @param {string} href
 * @returns {boolean}
 */
export function isPublishedPath(href) {
  const path = href.split(/[?#]/, 1)[0] ?? "";
  return path === "/" || path === "/docs" || path.startsWith("/docs/");
}

/**
 * Whether an app-absolute href names a route this build leaves out: true only
 * on the docs site, for a route of the local app (the dashboard, setup). A
 * link to one keeps its words and loses its target there, rather than leading
 * to a 404.
 *
 * @param {string} href
 * @returns {boolean}
 */
export function isLocalOnlyRoute(href) {
  return docsSite() !== null && !isPublishedPath(href);
}
