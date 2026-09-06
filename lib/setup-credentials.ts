/**
 * Credential shape checks and probe reconciliation for the setup wizard.
 *
 * Pure and client-safe (no "server-only" import): the wizard imports the shape
 * checks and `reconcileProbe`, and /api/studio/sync-status imports
 * `clientIdFingerprint` to describe the client id the server itself booted
 * with. Keeping both halves of the comparison in one module is the point — the
 * two sides have to agree on the fingerprint format, or the wizard would
 * report a mismatch for every correct paste.
 *
 * Every value is trimmed before it is judged: credentials arrive by paste, and
 * a paste often carries a trailing newline. Trimming is what the developer
 * meant, so the trimmed value is the credential everywhere — the shape check,
 * the comparison, and the .env snippet the wizard hands back.
 */

/**
 * Shortest value the wizard accepts. A sandbox Client ID and Client Secret are
 * both around 80 characters today, but PayPal has changed those lengths
 * before, so the gate sits well below it: this catches "I pasted the wrong
 * thing" (a name, a single character, half a copy), not a format that drifted.
 */
export const MIN_CREDENTIAL_LENGTH = 20;

export type CredentialField = "clientId" | "clientSecret";

const FIELD_LABEL: Record<CredentialField, string> = {
  clientId: "Client ID",
  clientSecret: "Client Secret",
};

/**
 * The inline hint for a field that cannot be holding a PayPal credential, or
 * null when the value is plausible.
 *
 * An empty field gets no hint: the wizard should not scold a field before it
 * has been typed into. `credentialLooksPlausible` still refuses to let it past.
 */
export function credentialShapeHint(
  value: string,
  field: CredentialField,
): string | null {
  const credential = value.trim();
  if (credential.length === 0) return null;
  if (/\s/.test(credential)) {
    return `That contains a space — a PayPal ${FIELD_LABEL[field]} is one unbroken string, so the paste probably picked up extra text.`;
  }
  if (credential.length < MIN_CREDENTIAL_LENGTH) {
    return `That looks too short — a PayPal ${FIELD_LABEL[field]} is around 80 characters.`;
  }
  return null;
}

/** True when a field holds something that could be a PayPal credential. */
export function credentialLooksPlausible(value: string): boolean {
  const credential = value.trim();
  return credential.length >= MIN_CREDENTIAL_LENGTH && !/\s/.test(credential);
}

/**
 * A comparable summary of a client id: its length plus the same first-six /
 * last-four window `getMaskedClientId` already shows in Settings. Enough to
 * tell "the server has what you typed" from "the server has something else"
 * — including a truncated paste, which the length catches — while the
 * response still carries no usable credential. Null when there is no id.
 */
export function clientIdFingerprint(id: string): string | null {
  const credential = id.trim();
  if (credential.length === 0) return null;
  return `${credential.length}:${credential.slice(0, 6)}:${credential.slice(-4)}`;
}

/** What the setup wizard's credential probe should report. */
export type ProbeVerdict = "detected" | "missing" | "mismatch";

/**
 * Reconcile the server's answer with what the wizard has in its own fields.
 *
 * "mismatch" is the case the probe used to render as a green "you're ready to
 * go": the server does have credentials, just not these ones — the developer
 * edited a different .env, pasted into the wrong project, or restarted before
 * saving. Reporting success there is worse than reporting nothing.
 *
 * Only the client id is compared, and only as a fingerprint. The secret the
 * wizard holds is never sent anywhere and never leaves the browser.
 */
export function reconcileProbe(
  server: { hasCredentials: boolean; clientIdFingerprint: string | null },
  typedClientId: string,
): ProbeVerdict {
  if (!server.hasCredentials) return "missing";
  const typed = clientIdFingerprint(typedClientId);
  // Nothing typed — or a server that reports credentials without an id, which
  // `hasCredentials` shouldn't allow — leaves nothing to contradict.
  if (!typed || !server.clientIdFingerprint) return "detected";
  return typed === server.clientIdFingerprint ? "detected" : "mismatch";
}
