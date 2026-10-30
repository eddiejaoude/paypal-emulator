/**
 * The snippets the "Point your app at it" guide renders (#1233), taken from
 * the Connect page's own templates rather than copied out of them, so the
 * guide and Connect cannot drift. tests/unit/point-your-app-snippets.test.ts
 * holds each one to the string Connect shows on a default install.
 *
 * The docs are not served by the PayPal Emulator a reader is running, so
 * the templates that take a URL get the documented default: the recording
 * proxy on the port the npm scripts bind. Connect, which is served by that
 * PayPal Emulator, passes the URL it is actually on (`getProxyBaseUrl`).
 */

import {
  envOffline,
  fetchClient,
  httpRecipe,
  paypalEmulatorRedirect,
  pythonSdkOverride,
  sandboxAppEnv,
  sdkInit,
  sdkOfflineRun,
  serverAction,
} from "@/components/dashboard/connect-snippets";
import { PROXY_PATH } from "@/lib/proxy-links";

/** The recording proxy on a default install: `npm run dev` binds port 2999. */
export const DOCUMENTED_PROXY_URL = `http://localhost:2999${PROXY_PATH}`;

/** One entry per card the guide shows, keyed by the section it sits in. */
export const POINT_YOUR_APP_SNIPPETS = {
  env: envOffline(DOCUMENTED_PROXY_URL),
  sdkClient: sdkInit,
  sdkPreload: paypalEmulatorRedirect,
  sdkRun: sdkOfflineRun(DOCUMENTED_PROXY_URL),
  fetchClient,
  serverAction,
  python: pythonSdkOverride,
  http: httpRecipe(DOCUMENTED_PROXY_URL),
  sandboxEnv: sandboxAppEnv(DOCUMENTED_PROXY_URL),
} as const;
