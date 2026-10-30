/**
 * Credential shape checks for the add-profile form.
 *
 * Pure and client-safe — no `import "server-only"`, and nothing here reads
 * `process.env` or touches state. That matters: the add-profile form is a
 * Client Component used by the first-run wizard, the header "+" and Settings,
 * and it cannot import `lib/credential-profiles.ts` (server-only, and it
 * imports the state store, which fences too). So this module is where the
 * constants and hints BOTH sides need live, and there is exactly one copy of
 * each.
 *
 * These are shape hints, not a verdict. PayPal decides whether a pair is
 * usable, and `saveCredentialProfile` asks it — a real sandbox token exchange
 * before anything is persisted. The checks below only catch "I pasted the
 * wrong thing" before a network round trip is spent on it.
 *
 * Every value is trimmed before it is judged: credentials arrive by paste, and
 * a paste often carries a trailing newline. Trimming is what the developer
 * meant, so the trimmed value is the credential everywhere — the shape check
 * here and the pair the token exchange is run with.
 */

/**
 * Shortest value the form accepts. A sandbox Client ID and Client Secret are
 * both around 80 characters today, but PayPal has changed those lengths
 * before, so the gate sits well below it: this catches "I pasted the wrong
 * thing" (a name, a single character, half a copy), not a format that drifted.
 */
export const MIN_CREDENTIAL_LENGTH = 20;

/**
 * Longest label a profile may carry — a name for a sandbox app, not prose.
 * Lives in this client-safe leaf rather than beside the profile store because
 * the add-profile form is a Client Component and cannot import past that
 * module's "server-only" fence; one constant, both sides.
 */
export const MAX_PROFILE_LABEL = 40;

/**
 * Where a developer is told to go to add a sandbox. ONE definition, composed
 * into every sentence that names the place — server messages
 * (lib/credential-profiles.ts's NO_SANDBOX_CREDENTIALS_MESSAGE, the 401
 * rewrite in lib/paypal-api.ts) and the Client Components that nudge, alike.
 *
 * It is a constant because the place MOVES: Phase 2 had to read "in Settings"
 * because the header "+" did not ship until Phase 4, and Phase 4 flips exactly
 * this line. Fourteen strings said "+ in the header" while that control did
 * not exist, which sent a developer with no profile looking for a button that
 * was not there — and fourteen copies is how that outlives the Phase it
 * belonged to.
 */
export const ADD_SANDBOX_HINT = "with + in the header";

export type CredentialField = "clientId" | "clientSecret";

const FIELD_LABEL: Record<CredentialField, string> = {
  clientId: "Client ID",
  clientSecret: "Client Secret",
};

/**
 * The inline hint for a field that cannot be holding a PayPal credential, or
 * null when the value is plausible.
 *
 * An empty field gets no hint: the form should not scold a field before it
 * has been typed into. It is still refused: the add-sandbox form's
 * `problemsOf` says so on submit, and `saveCredentialProfile` refuses it
 * server-side through `credentialLooksPlausible`.
 */
export function credentialShapeHint(
  value: string,
  field: CredentialField,
): string | null {
  const credential = value.trim();
  if (credential.length === 0) return null;
  if (/\s/.test(credential)) {
    return `That contains a space: a PayPal ${FIELD_LABEL[field]} is one unbroken string, so the paste probably picked up extra text.`;
  }
  if (credential.length < MIN_CREDENTIAL_LENGTH) {
    return `That looks too short: a PayPal ${FIELD_LABEL[field]} is around 80 characters.`;
  }
  return null;
}

/** True when a field holds something that could be a PayPal credential. */
export function credentialLooksPlausible(value: string): boolean {
  const credential = value.trim();
  return credential.length >= MIN_CREDENTIAL_LENGTH && !/\s/.test(credential);
}

/**
 * The client id the emulator documents (README "30-second start"), used as both
 * halves of the pair. Not a secret: the emulator's token handler accepts any
 * non-empty pair, and PayPal's sandbox refuses this one.
 */
export const EMULATOR_CLIENT_ID = "paypal-emulator-mock";

export const CREDENTIAL_KINDS = [
  "emulator-pair",
  "paypal-shaped",
  "other",
] as const;

/**
 * What kind of client id a developer's app sent on a token exchange
 * (#1192): the emulator's documented one, one shaped like a PayPal
 * credential, or neither.
 */
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];

/** A stored value read back without trusting it: a later build's kind is not one. */
export function isCredentialKind(value: unknown): value is CredentialKind {
  return (CREDENTIAL_KINDS as readonly unknown[]).includes(value);
}

/**
 * Classify a client id, never the secret: the function takes no secret, so
 * nothing that reaches it can store, log or compare one. Equality with
 * EMULATOR_CLIENT_ID comes first because that literal is exactly
 * MIN_CREDENTIAL_LENGTH characters and would otherwise pass the shape rule.
 */
export function classifyClientId(clientId: string): CredentialKind {
  const id = clientId.trim();
  if (id === EMULATOR_CLIENT_ID) return "emulator-pair";
  return credentialLooksPlausible(id) ? "paypal-shaped" : "other";
}
