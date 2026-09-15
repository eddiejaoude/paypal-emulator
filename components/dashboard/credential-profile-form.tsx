"use client";

/**
 * The ONE add-a-sandbox form. The first-run wizard and the Settings profile
 * card both render this component — and the header "+" Phase 4 adds will
 * render the same one. Two copies of a form that persists secrets is two
 * chances for one of them to drift into skipping a check the other makes.
 *
 * The shape hints (`credentialShapeHint`) fire as the developer types, before
 * anything is sent: credentials arrive by paste, and the two failures a paste
 * actually produces are "half a copy" and "picked up the surrounding text".
 * Catching those here costs nothing; catching them at PayPal costs a round
 * trip and comes back as `invalid_client`, which reads like the credentials
 * are wrong rather than truncated.
 *
 * The server's error is rendered VERBATIM. `saveCredentialProfile` runs a real
 * sandbox token exchange before it persists anything, and the message it
 * returns for a 401 is the one that tells a developer they pasted their Live
 * credentials into a sandbox-only tool. Rewording it here would replace the
 * only sentence in the flow that explains the failure.
 *
 * The secret is a controlled value in this component's own state and is sent
 * only as a Server Action argument: never a query string, never a
 * `defaultValue` the server rendered, never a toast.
 */

import { useId, useState } from "react";

import { saveCredentialProfile } from "@/app/actions/credentials";
import {
  credentialLooksPlausible,
  credentialShapeHint,
  MAX_PROFILE_LABEL,
} from "@/lib/setup-credentials";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";

export interface CredentialProfileFormProps {
  /** Wizard sets dataSource = "real" on success; header "+" and Settings do not. */
  activateAsDataSource?: boolean;
  /**
   * Called after a successful save with the created profile's id, the `app_id`
   * PayPal reported, and the name that was submitted. The label is reported
   * because the caller cannot look it up yet: the header sheet raises a
   * receipt naming the app it just activated (components/layout/header/
   * sandbox-switcher.tsx) before the revalidated profile list has arrived.
   */
  onSaved?: (result: {
    profileId: string;
    appId: string | null;
    label: string;
  }) => void;
  /** Rendered beside the submit button for related actions such as Cancel. */
  secondaryAction?: React.ReactNode;
  /** Rendered under the submit row — the wizard puts "Start offline instead" here. */
  footer?: React.ReactNode;
  /** Compact styling for the header sheet; the wizard uses the roomy default. */
  dense?: boolean;
}

/** The hint under a field: grey help text, or amber when it is a complaint. */
function FieldHint({
  children,
  warn = false,
}: {
  children: React.ReactNode;
  warn?: boolean;
}) {
  return (
    <p
      className={`mt-1 text-[11px] ${warn ? "text-amber-400" : "text-zinc-400"}`}
    >
      {children}
    </p>
  );
}

export function CredentialProfileForm({
  activateAsDataSource = false,
  onSaved,
  secondaryAction,
  footer,
  dense = false,
}: CredentialProfileFormProps) {
  const [label, setLabel] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [notes, setNotes] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const { run, isPending, error, setError } = useServerAction({
    // The form keeps every field on failure (cleared only in onSuccess), so
    // "reload" would cost the reader the secret they just pasted. Say what is
    // kept and check the stored list, which is on the same surface, before a
    // retry (#415 review).
    fallbackError:
      "Studio could not save that sandbox. Your entries are still here: " +
      "check the list of sandboxes for it before saving again.",
  });

  // One id prefix per instance: the header sheet and the Settings card can be
  // mounted at the same time, and two <label for> pairs sharing an id point
  // the second form's labels at the first form's fields.
  const ids = useId();
  const fieldId = (name: string) => `${ids}-${name}`;

  const clientIdHint = credentialShapeHint(clientId, "clientId");
  const secretHint = credentialShapeHint(secret, "clientSecret");
  const trimmedLabel = label.trim();

  const ready =
    trimmedLabel.length > 0 &&
    trimmedLabel.length <= MAX_PROFILE_LABEL &&
    credentialLooksPlausible(clientId) &&
    credentialLooksPlausible(secret);

  function submit(event: React.FormEvent) {
    event.preventDefault();
    // `maxLength` on the input stops typing and pasting past the limit, but it
    // is a browser courtesy, not a guarantee — the length is re-checked here
    // so the label the server truncates is never a label the user could not
    // see they had exceeded.
    if (trimmedLabel.length === 0) {
      setError(
        "Give this sandbox a name so you can tell it from the next one.",
      );
      return;
    }
    if (trimmedLabel.length > MAX_PROFILE_LABEL) {
      setError(`Keep the name to ${MAX_PROFILE_LABEL} characters or fewer.`);
      return;
    }

    run(
      () =>
        saveCredentialProfile({
          label: trimmedLabel,
          clientId: clientId.trim(),
          secret: secret.trim(),
          // Blank optional fields are absent, not empty strings: the summary
          // renders `notes` when it is non-null, and "" would render an empty
          // line under every profile that skipped them.
          notes: notes.trim() || undefined,
          accountEmail: accountEmail.trim() || undefined,
          activateAsDataSource,
        }),
      {
        onSuccess: (result) => {
          setLabel("");
          setClientId("");
          setSecret("");
          setNotes("");
          setAccountEmail("");
          setShowSecret(false);
          // `profileId` is optional on the action's result type because the
          // failure path carries no fields; the success path always sets it.
          if (result.profileId) {
            onSaved?.({
              profileId: result.profileId,
              appId: result.appId ?? null,
              // The name as it was SENT, captured from this render's closure
              // rather than read back from state: the fields are cleared two
              // lines above, so `label` is already "" by the next render.
              label: trimmedLabel,
            });
          }
        },
      },
    );
  }

  const gap = dense ? "space-y-2.5" : "space-y-4";
  const labelClass = "block text-xs font-medium text-zinc-300";

  return (
    <form
      onSubmit={submit}
      className={gap}
      data-testid="credential-profile-form"
    >
      <div>
        <label htmlFor={fieldId("label")} className={labelClass}>
          Name
        </label>
        <Input
          id={fieldId("label")}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Marketplace sandbox"
          maxLength={MAX_PROFILE_LABEL}
          required
          autoFocus={!dense}
          className="font-sans"
        />
        <FieldHint>
          Yours to choose. PayPal cannot tell Studio the app&apos;s name, so
          this is how you will recognise it in the switcher.
        </FieldHint>
      </div>

      <div>
        <label htmlFor={fieldId("client-id")} className={labelClass}>
          Client ID
        </label>
        <Input
          id={fieldId("client-id")}
          value={clientId}
          onChange={(e) => setClientId(e.target.value)}
          placeholder="AeA1QIZ…"
          autoComplete="off"
          spellCheck={false}
          required
        />
        {clientIdHint ? (
          <FieldHint warn>{clientIdHint}</FieldHint>
        ) : (
          <FieldHint>
            From the <span className="font-medium">Sandbox</span> tab of your
            app at developer.paypal.com, not the Live tab.
          </FieldHint>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between">
          <label htmlFor={fieldId("secret")} className={labelClass}>
            Secret
          </label>
          <Button
            variant="link"
            size="none"
            onClick={() => setShowSecret((v) => !v)}
            className="text-[11px]"
          >
            {showSecret ? "Hide" : "Show"}
          </Button>
        </div>
        <Input
          id={fieldId("secret")}
          type={showSecret ? "text" : "password"}
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder="EL1tVxAj…"
          autoComplete="off"
          spellCheck={false}
          required
        />
        {secretHint ? (
          <FieldHint warn>{secretHint}</FieldHint>
        ) : (
          <FieldHint>
            Stored in Studio&apos;s own data directory, readable only by you.
            Never sent anywhere except PayPal.
          </FieldHint>
        )}
      </div>

      <div>
        <label htmlFor={fieldId("account-email")} className={labelClass}>
          Sandbox account email{" "}
          <span className="text-zinc-400">(optional)</span>
        </label>
        <Input
          id={fieldId("account-email")}
          type="email"
          value={accountEmail}
          onChange={(e) => setAccountEmail(e.target.value)}
          placeholder="sb-buyer@business.example.com"
          autoComplete="off"
        />
      </div>

      <div>
        <label htmlFor={fieldId("notes")} className={labelClass}>
          Notes <span className="text-zinc-400">(optional)</span>
        </label>
        <Input
          id={fieldId("notes")}
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Subscriptions only, webhooks off"
          className="font-sans"
        />
      </div>

      {/* The server's words, unedited — see the file comment. */}
      {error && <InlineError role="alert">{error}</InlineError>}

      <div className="flex items-center gap-3 pt-1">
        <Button
          type="submit"
          variant="primary"
          size={dense ? "md" : "lg"}
          disabled={isPending || !ready}
          className="font-medium"
        >
          {isPending ? "Checking with PayPal…" : "Add sandbox app"}
        </Button>
        {secondaryAction}
        {isPending && (
          <span className="text-[11px] text-zinc-400">
            Exchanging your credentials for a sandbox token.
          </span>
        )}
      </div>

      {footer}
    </form>
  );
}
