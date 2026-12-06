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
 * Where the public docs site is served (#1439): a subdomain of a domain the
 * maintainer already owns, so its URLs stay the same on any host, robots.txt
 * sits at a domain root, and there is no base path. A domain registered with
 * PayPal's mark in it was turned down: PayPal recovers those through UDRP,
 * and losing the domain would take every URL with it. A fork publishing its
 * own docs sets this to wherever its Pages site is served: its own custom
 * domain, or `https://<owner>.github.io/<repo>/`, whose path becomes the base
 * path.
 *
 * `npm run docs:export` builds for this address unless
 * PAYPAL_EMULATOR_DOCS_SITE_URL names another, such as a local preview.
 */
export const DOCS_SITE_URL = "https://paypal-emulator.eddiejaoude.io/";

/**
 * The entries directly under app/ that the docs site is built from. Every
 * other route stays out, so a route added to the local app can never break
 * the export: it is simply not part of it. The error boundaries stay out
 * too: they point at the dashboard's settings and tell the reader to restart
 * PayPal Emulator, which is no advice for a static site, and Next's own
 * boundaries stand in for them there.
 *
 * @type {readonly string[]}
 */
export const PUBLISHED_APP_ENTRIES = Object.freeze([
  "docs",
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
 * The docs site next.config.ts builds for, refusing the variable anywhere
 * but the export's copy of the tree. Set for the full app (a line in
 * .env.local, an exported shell variable), it would make even `next dev` a
 * static export, which runs without proxy.ts and so without the Host gate and
 * the Content Security Policy. The copy has no proxy.ts, so its presence
 * says this is the app.
 *
 * @param {boolean} hasProxy Whether proxy.ts sits beside the config.
 * @returns {DocsSite | null}
 */
export function docsSiteForBuild(hasProxy) {
  const site = docsSite();
  if (site && hasProxy) {
    throw new Error(
      "PAYPAL_EMULATOR_DOCS_SITE_URL is set, but only `npm run docs:export` may set it: here it would build PayPal Emulator as a static site without proxy.ts, its Host gate and its Content Security Policy. Remove it from .env.local or your shell.",
    );
  }
  return site;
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

/**
 * A root-relative URL as a page should request it: with the docs site's base
 * path in front when it has one. Next adds the base path to `next/link` and
 * to its own assets, but not to a media `src`, a poster or a favicon URL
 * written by hand. Elsewhere it returns `path` unchanged.
 *
 * Server-side only: it reads the environment, which a client bundle does not
 * carry, so a client component takes the URL ready-made from its server
 * parent.
 *
 * @param {string} path
 * @returns {string}
 */
export function withBasePath(path) {
  return `${docsSite()?.basePath ?? ""}${path}`;
}
