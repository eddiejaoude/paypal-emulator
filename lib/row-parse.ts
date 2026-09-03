/**
 * Row-mapping helpers shared by every SQLite-backed store.
 *
 * Rows are self-written, but that is not the same as trustworthy: a value
 * written by an older build, or a JSON column truncated by a crash, would
 * otherwise surface as broken UI far from its cause. Both helpers answer the
 * same way — take the stored value if it is still valid, fall back if not —
 * so no read path has to choose between crashing and lying.
 *
 * Pure and dependency-free: no "server-only", so unit tests and the pure
 * mappers in lib/event-mapping.ts can use them too.
 */

/**
 * Narrow a stored string to a known union member, or fall back.
 *
 * A bare `as` cast would let an unknown value masquerade as a valid member
 * and reach code that switches exhaustively over it.
 */
export function parseEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  const s = String(value);
  return (allowed as readonly string[]).includes(s) ? (s as T) : fallback;
}

/**
 * Parse a stored JSON column, falling back when it is not parseable.
 *
 * The fallback is what makes a damaged row survivable: one unparseable
 * `attempts` array must not take down the whole webhook feed with it. Note
 * that the shape is asserted, not validated — the caller owns the column and
 * the writer that filled it.
 */
export function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  try {
    const parsed: unknown = JSON.parse(String(value));
    return parsed == null ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}
