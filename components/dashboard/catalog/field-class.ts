/**
 * The one field class every control in the catalog editor wears. Shared by the
 * product and plan cards and the add controls, so a field cannot drift into a
 * second look halfway down the form.
 */

// w-full + min-w-0: an <input> carries an intrinsic ~20-character width, so
// two of them side by side (Type/Category, the billing row) held this form at
// 410px and pushed it off a 390px screen.
export const INPUT =
  "w-full min-w-0 rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-sm text-zinc-200 focus:border-blue-500 focus:outline-none";
