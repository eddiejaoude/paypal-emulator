/**
 * LIKE pattern building, in one place.
 *
 * `%` and `_` are wildcards inside a LIKE pattern, and user input reaches
 * these queries directly: a payments search for "50%" matched every row whose
 * key merely started with "50", and "a_b" matched "axb". Stripping the two
 * characters (the older workaround in the event store) is not a fix either —
 * it makes the query answer a question nobody asked, silently.
 *
 * The fix is SQL's own: escape them and declare the escape character. Both
 * halves have to agree, so the pattern builder and the clause live together
 * and are used as a pair.
 */

/** The escape character declared by LIKE_ESCAPE — backslash. */
const ESCAPE_CHAR = "\\";

/**
 * The `ESCAPE` clause every LIKE built here must carry. Without it SQLite has
 * no escape character at all and the backslashes below would be matched
 * literally.
 */
export const LIKE_ESCAPE = `ESCAPE '${ESCAPE_CHAR}'`;

/** A contains-pattern (`%value%`) with the wildcards in `value` neutralised. */
export function likeContains(value: string): string {
  return `%${escapeLike(value)}%`;
}

/** A starts-with pattern (`value%`) with the wildcards in `value` neutralised. */
export function likeStartsWith(value: string): string {
  return `${escapeLike(value)}%`;
}

/** Neutralise LIKE's wildcards — and the escape character itself, first. */
function escapeLike(value: string): string {
  return value
    .replaceAll(ESCAPE_CHAR, `${ESCAPE_CHAR}${ESCAPE_CHAR}`)
    .replaceAll("%", `${ESCAPE_CHAR}%`)
    .replaceAll("_", `${ESCAPE_CHAR}_`);
}
