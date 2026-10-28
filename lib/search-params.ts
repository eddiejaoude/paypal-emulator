/**
 * The longest value a dashboard page reads from one query parameter.
 *
 * No id PayPal Emulator stores approaches it (an order id is 17 characters, the
 * column caps at 64), so slicing here cannot turn one id into another: a
 * value this long matches nothing before and after the slice. What it stops
 * is an arbitrarily large query string travelling into a query.
 */
export const MAX_PARAM_VALUE = 256;

/**
 * One value from a query parameter that may legally arrive repeated.
 *
 * Next types a search parameter `string | string[] | undefined`, and
 * `?resource=a&resource=b` really does arrive as an array: reading it as a
 * string threw a TypeError and rendered the error boundary blaming a
 * corrupted data file (found in review). The first value wins, because a
 * list is one question asked twice.
 */
export function firstParam(
  value: string | string[] | undefined,
): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_PARAM_VALUE);
}
