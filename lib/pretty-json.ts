/**
 * A stored or received body, pretty-printed when it is JSON and exactly as it
 * arrived when it is not: a body truncated at ingest, a gateway's HTML error
 * page, or an empty string are shown, not thrown on.
 *
 * Pure and dependency-free: the Requests inspector, the webhook attempt
 * timeline and the subscription page's Resource JSON tab all print bodies
 * this way.
 */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}
