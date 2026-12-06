import { snippetCard } from "../../../e2e/support/snippet-card";
import type { Shot } from "../shot";

/**
 * The consent page answers only for a client registered in
 * PAYPAL_EMULATOR_LOGIN_CLIENTS (lib/emulator/login.ts), so these routes use
 * the demo clients the docs register: `curl-demo` from
 * app/docs/log-in-with-paypal and `nextjs-login-demo` from
 * app/docs/examples/nextjs-login. The generator's server has to register both.
 */
const CONSENT_HEADING = "Sign in to your app with a synthetic identity";

/** The curl walkthrough's step 2 URL, word for word. */
const CURL_DEMO_CONSENT =
  "/connect?flowEntry=static&client_id=curl-demo&response_type=code" +
  "&scope=openid%20profile%20email" +
  "&redirect_uri=http%3A%2F%2F127.0.0.1%3A8765%2Fcallback&state=demo-state";

/**
 * What the Next.js login example sends: its client, its callback, a state and
 * an S256 PKCE challenge (RFC 7636's example value, 43 base64url characters).
 */
const NEXTJS_LOGIN_CONSENT =
  "/connect?client_id=nextjs-login-demo&response_type=code" +
  "&scope=openid%20profile%20email" +
  "&redirect_uri=http%3A%2F%2F127.0.0.1%3A2997%2Fapi%2Fauth%2Fcallback%2Fpaypal" +
  "&state=juniper-notes-state" +
  "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM" +
  "&code_challenge_method=S256";

/** Shots that only read: they open pages, tabs, menus and drawers. */
export const read: Shot[] = [
  {
    name: "log-in-with-paypal-consent",
    docs: "/docs/log-in-with-paypal",
    route: CURL_DEMO_CONSENT,
    title: "Log in with PayPal: consent page",
    ready: (page) =>
      page.getByRole("heading", { level: 1, name: CONSENT_HEADING }),
    highlights: [
      {
        target: (page) =>
          page.getByRole("group", { name: "Synthetic identity" }),
        label: "Three synthetic identities, no password",
        place: "right",
      },
      {
        target: (page) =>
          page.getByRole("button", { name: "Share identity and continue" }),
        label: "Sends a code for the chosen identity to your app",
        place: "right",
      },
    ],
  },
  {
    name: "nextjs-login-consent",
    docs: "/docs/examples/nextjs-login",
    route: NEXTJS_LOGIN_CONSENT,
    title: "Log in with PayPal: Next.js example consent",
    ready: (page) =>
      page.getByRole("heading", { level: 1, name: CONSENT_HEADING }),
    highlights: [
      {
        target: (page) =>
          page
            .getByRole("main")
            .getByText("nextjs-login-demo", { exact: true }),
        label: "The example's registered client id",
        place: "left",
      },
      {
        target: (page) =>
          page
            .getByRole("main")
            .getByText("http://127.0.0.1:2997/api/auth/callback/paypal", {
              exact: true,
            }),
        label: "Returns only to the exact registered callback",
        place: "right",
      },
    ],
  },
  {
    name: "connect-sdk-shim-script-tag",
    docs: "/docs/examples/paypal-v6-sample",
    route: "/dashboard/connect",
    title: "Connect: Official SDK tab",
    ready: (page) =>
      page.getByRole("tab", { name: "Official SDK", selected: true }),
    highlights: [
      {
        target: (page) => snippetCard(page, "your checkout page"),
        label: "Swap this one script tag to run the button offline",
      },
    ],
  },
];

/** Shots that change data. They run after every read shot (shots/index.ts). */
export const mutating: Shot[] = [];
