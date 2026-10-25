/**
 * Fallback for the dashboard's implicit `children` slot (#24).
 *
 * /dashboard has a named parallel slot (`@modal`, filled by the intercepted
 * /approve route), and `children` is a slot too — "app/dashboard/page.js is
 * equivalent to app/dashboard/@children/page.js". On a HARD load Next cannot
 * recover a slot's active state, and the docs are explicit about what happens
 * to a slot with no `default.js`: a 404, for `children` as much as for
 * `@modal`. `@modal/default.tsx` has always returned null for exactly this
 * reason; this is the other half of the pair.
 *
 * It renders the overview, which is what `page.tsx` renders at this segment:
 * the state this file covers is "a modal is up and the page beneath it is
 * unknown", and the page beneath the approval overlay is the dashboard.
 * `notFound()` would be the other option — the docs' way of keeping the old
 * 404 — but PayPal Emulator has a working page to show, so showing it beats refusing.
 */
export { default } from "./page";
