/**
 * Only ever link out to http(s) URLs. approveUrl comes from an API response
 * (links[rel=approve]) — self-generated or PayPal's today, but guard the
 * scheme so a future data path can never smuggle javascript: into an href.
 */
export function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
