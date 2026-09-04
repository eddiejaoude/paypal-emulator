/**
 * Indexed reads for the tests, under `noUncheckedIndexedAccess`.
 *
 * The flag types every `array[i]` as `T | undefined`, which is the truth: the
 * index may be past the end. A test that has just built or asserted a
 * collection knows the element is there, and the interesting failure is
 * "there were 2 rows, not 3" — not `TypeError: Cannot read properties of
 * undefined`. These helpers say which element is expected and fail with the
 * length when it is missing, which is why the specs use them instead of a
 * non-null assertion on every line.
 */

/** `array[index]`, or a failure naming the index and how many there were. */
export function at<T>(array: ArrayLike<T>, index: number): T {
  const value = array[index];
  if (value === undefined) {
    throw new Error(
      `Expected an element at index ${index}, but the collection has ` +
        `${array.length}`,
    );
  }
  return value;
}

/** `map[key]` for a plain object, or a failure naming the key it wanted. */
export function key<T>(record: Record<string, T>, name: string): T {
  const value = record[name];
  if (value === undefined) {
    throw new Error(
      `Expected a value under "${name}", but the keys are ` +
        `${Object.keys(record).join(", ") || "(none)"}`,
    );
  }
  return value;
}
