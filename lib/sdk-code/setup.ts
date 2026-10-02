/**
 * Where a developer's app keeps its one PayPal Server SDK client, and what
 * that module exports.
 *
 * Two snippets have to agree on it: the client setup the Connect wizard and
 * the generated-code panel show (`sdkClient` in
 * components/dashboard/connect-snippets.ts), and every call the generator in
 * `lib/sdk-code/index.ts` writes, which imports the client instead of
 * repeating credentials inline (#362). This module is two strings and
 * nothing else, so the Connect page does not pull the generator's operation
 * model into its bundle.
 */

/** The file the client setup goes in. */
export const SDK_CLIENT_FILE = "lib/paypal.ts";

/** The name the client is exported under from that file. */
export const SDK_CLIENT_EXPORT = "paypal";
