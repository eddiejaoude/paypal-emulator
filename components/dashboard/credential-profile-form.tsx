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
 * The submit button is never disabled for a field problem, only while the
 * save is in flight (#843). A disabled button says nothing about why, a
 * keyboard user Tabs straight past it, and it blocks the very submit that
 * would explain the problem. So pressing it with a bad field names the
 * problem in that field's hint, announces it, marks the field invalid and
 * moves focus to it (or to a summary of every problem when more than one
 * field is wrong). Every hint is the field's `aria-describedby`, so it is
 * read on focus.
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

import { useEffect, useId, useRef, useState } from "react";

import { saveCredentialProfile } from "@/app/actions/credentials";
import {
  credentialShapeHint,
  MAX_PROFILE_LABEL,
} from "@/lib/setup-credentials";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InlineError } from "@/components/ui/inline-error";
import { useServerAction } from "@/components/ui/use-server-action";
import { navLabel } from "@/components/layout/nav-items";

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
  /**
   * Focus the Name field on mount. Defaults to on for the roomy layout and
   * off for `dense`. The wizard turns it off because it moves focus to the
   * step heading itself, so Name is never focused on the way (#909).
   */
  autoFocus?: boolean;
}

/** The fields a save cannot go ahead without, in the order they are drawn. */
const REQUIRED_FIELDS = ["label", "clientId", "secret"] as const;
type RequiredField = (typeof REQUIRED_FIELDS)[number];
type FieldProblems = Partial<Record<RequiredField, string>>;

/** Each field's label, as the problem summary names it. */
const FIELD_NAME: Record<RequiredField, string> = {
  label: "Name",
  clientId: "Client ID",
  secret: "Secret",
};

/** The `fieldId` suffix of each field's input; its hint is `<suffix>-hint`. */
const FIELD_ID: Record<RequiredField, string> = {
  label: "label",
  clientId: "client-id",
  secret: "secret",
};

/**
 * What stops a save, per field, or an empty object when nothing does. Checked
 * on submit rather than by disabling the button (see the file comment).
 *
 * The credential checks reuse `credentialShapeHint`, so the sentence a submit
 * shows is the one the field was already showing as the developer typed. That
 * hint is deliberately silent on an empty field, so an empty one gets its own
 * sentence here: it is only said once the developer has asked to save.
 */
function problemsOf(values: Record<RequiredField, string>): FieldProblems {
  const problems: FieldProblems = {};
  const label = values.label.trim();
  // `maxLength` on the input stops typing and pasting past the limit, but it
  // is a browser courtesy, not a guarantee — the length is re-checked here
  // so the label the server truncates is never a label the user could not
  // see they had exceeded.
  if (label.length === 0) {
    problems.label =
      "Give this sandbox a name so you can tell it from the next one.";
  } else if (label.length > MAX_PROFILE_LABEL) {
    problems.label = `Keep the name to ${MAX_PROFILE_LABEL} characters or fewer.`;
  }
  const clientId =
    credentialShapeHint(values.clientId, "clientId") ??
    (values.clientId.trim() === ""
      ? "Paste the Client ID from the Sandbox tab of your app at developer.paypal.com."
      : null);
  if (clientId) problems.clientId = clientId;
  const secret =
    credentialShapeHint(values.secret, "clientSecret") ??
    (values.secret.trim() === ""
      ? "Paste the Secret from the Sandbox tab of your app at developer.paypal.com."
      : null);
  if (secret) problems.secret = secret;
  return problems;
}

/**
 * The hint under a field: grey help text, or amber when it is a complaint.
 * Always rendered with an `id` the field's `aria-describedby` points at, so
 * what is on screen under a field is what a screen reader reads on focus.
 * `alert` makes it announce itself as it mounts (see `hintFor` in the form).
 */
function FieldHint({
  id,
  children,
  warn = false,
  alert = false,
}: {
  id: string;
  children: React.ReactNode;
  warn?: boolean;
  alert?: boolean;
}) {
  return (
    <p
      id={id}
      role={alert ? "alert" : undefined}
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
  autoFocus,
}: CredentialProfileFormProps) {
  const [label, setLabel] = useState("");
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [notes, setNotes] = useState("");
  const [accountEmail, setAccountEmail] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  // What the last submit refused, per field. A field's entry goes as soon as
  // the field is edited: from then on its live shape hint speaks for it.
  const [problems, setProblems] = useState<FieldProblems>({});
  // The one field a submit refused on its own, and which attempt that was.
  // Its hint is rendered as an alert keyed by the attempt (see `hintFor`).
  const [announced, setAnnounced] = useState<{
    field: RequiredField;
    attempt: number;
  } | null>(null);
  // A ref, not state: which element to focus after the refused submit has
  // rendered is not something this draws (same pattern as SchemaForm's
  // pendingFocus, components/dashboard/explorer/schema-form.tsx).
  const pendingFocus = useRef<string | null>(null);
  const { run, isPending, error, setError } = useServerAction({
    // The form keeps every field on failure (cleared only in onSuccess), so
    // "reload" would cost the reader the secret they just pasted. Say what is
    // kept and check the stored list, which is on the same surface, before a
    // retry (#415 review).
    fallbackError:
      "PayPal Emulator could not save that sandbox. Your entries are still here: " +
      "check the list of sandboxes for it before saving again.",
  });

  // One id prefix per instance: the header sheet and the Settings card can be
  // mounted at the same time, and two <label for> pairs sharing an id point
  // the second form's labels at the first form's fields.
  const ids = useId();
  const fieldId = (name: string) => `${ids}-${name}`;
  const summaryId = fieldId("problems");
  const errorId = fieldId("error");

  // No dependency array: the request is placed in the submit handler, so the
  // render it must run after (the one that draws the summary) is the next one.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    document.getElementById(target)?.focus();
  });

  const clientIdHint = credentialShapeHint(clientId, "clientId");
  const secretHint = credentialShapeHint(secret, "clientSecret");
  const trimmedLabel = label.trim();
  const refused = REQUIRED_FIELDS.filter((field) => problems[field]);

  /** Drop a field's refusal once it is edited, then store the new value. */
  function edit(field: RequiredField, set: (value: string) => void) {
    return (event: React.ChangeEvent<HTMLInputElement>) => {
      set(event.target.value);
      setProblems(({ [field]: _edited, ...rest }) => rest);
    };
  }

  /** A required field's hint id: `<FIELD_ID suffix>-hint`, the one spelling. */
  function hintId(field: RequiredField) {
    return fieldId(`${FIELD_ID[field]}-hint`);
  }

  /**
   * The props that tie a required field to its hint and its refusal. The
   * border is painted from the ARIA state, as SchemaForm does: `Input`
   * appends `className` after FIELD_CLASS, and only the attribute-qualified
   * selector outranks its `border-zinc-700` on specificity.
   */
  function describe(
    field: RequiredField,
    complaint: string | null,
    className = "",
  ) {
    return {
      id: fieldId(FIELD_ID[field]),
      "aria-describedby": hintId(field),
      "aria-invalid": complaint ? true : undefined,
      className: `aria-invalid:border-amber-500 ${className}`.trim(),
    } as const;
  }

  /**
   * A required field's hint: its complaint when it has one, else its help.
   *
   * When a submit refused this field alone, the refusal is an alert keyed by
   * the attempt, so every refused attempt mounts a fresh `<p role="alert">`
   * and is announced. Moving focus is not enough on its own: the likeliest
   * keyboard path is Enter in the very field that is wrong, where `.focus()`
   * is a no-op and the hint already showed the same words, so nothing would
   * change on screen or in the accessibility tree. Two or more refused fields
   * are not alerts: focus moves to the summary, which reads its own title,
   * and three alerts at once would talk over it.
   */
  function hintFor(
    field: RequiredField,
    complaint: string | null,
    help: React.ReactNode,
  ) {
    const attempt =
      announced?.field === field && problems[field] ? announced.attempt : null;
    return (
      <FieldHint
        key={attempt ?? "hint"}
        id={hintId(field)}
        warn={complaint !== null}
        alert={attempt !== null}
      >
        {complaint ?? help}
      </FieldHint>
    );
  }

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const found = problemsOf({ label, clientId, secret });
    const refusedNow = REQUIRED_FIELDS.filter((field) => found[field]);
    const [first] = refusedNow;
    if (first) {
      setProblems(found);
      setAnnounced((previous) =>
        refusedNow.length === 1
          ? { field: first, attempt: (previous?.attempt ?? 0) + 1 }
          : null,
      );
      // A server refusal from an earlier attempt is not about these values.
      setError(null);
      pendingFocus.current =
        refusedNow.length > 1 ? summaryId : fieldId(FIELD_ID[first]);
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
  const clientIdComplaint = problems.clientId ?? clientIdHint;
  const secretComplaint = problems.secret ?? secretHint;

  return (
    <form
      // No `noValidate`, only no `required`: the browser's `type="email"`
      // check is the only one the optional account email gets, and the
      // server stores it unchecked (app/actions/credentials.ts).
      onSubmit={submit}
      className={gap}
      data-testid="credential-profile-form"
    >
      {/* More than one field refused: one place that lists them all, each a
          way to the field. One field refused: focus goes to the field itself,
          and its hint announces the refusal (see `hintFor`). */}
      {refused.length > 1 && (
        <div
          id={summaryId}
          role="group"
          aria-labelledby={`${summaryId}-title`}
          tabIndex={-1}
          className="rounded border border-amber-800 bg-amber-950/40 px-3 py-2 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
        >
          <p id={`${summaryId}-title`} className="font-medium text-amber-300">
            Fix {refused.length} fields before PayPal Emulator checks with
            PayPal
          </p>
          <ul className="mt-1 space-y-1">
            {refused.map((field) => (
              <li key={field}>
                <Button
                  variant="link"
                  size="none"
                  onClick={() =>
                    document.getElementById(fieldId(FIELD_ID[field]))?.focus()
                  }
                  className="min-h-6 text-left text-xs text-amber-300"
                >
                  {FIELD_NAME[field]}: {problems[field]}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div>
        <label htmlFor={fieldId(FIELD_ID.label)} className={labelClass}>
          Name
        </label>
        <Input
          {...describe("label", problems.label ?? null, "font-sans")}
          value={label}
          onChange={edit("label", setLabel)}
          placeholder="Marketplace sandbox"
          maxLength={MAX_PROFILE_LABEL}
          autoFocus={autoFocus ?? !dense}
        />
        {hintFor(
          "label",
          problems.label ?? null,
          <>
            Yours to choose. PayPal cannot tell PayPal Emulator the app&apos;s
            name, so this is how you will recognize it in the switcher.
          </>,
        )}
      </div>

      <div>
        <label htmlFor={fieldId(FIELD_ID.clientId)} className={labelClass}>
          Client ID
        </label>
        <Input
          {...describe("clientId", clientIdComplaint)}
          value={clientId}
          onChange={edit("clientId", setClientId)}
          placeholder="AeA1QIZ…"
          autoComplete="off"
          spellCheck={false}
        />
        {hintFor(
          "clientId",
          clientIdComplaint,
          <>
            From the <span className="font-medium">Sandbox</span> tab of your
            app at developer.paypal.com, not the Live tab.
          </>,
        )}
      </div>

      <div>
        <div className="flex items-center justify-between">
          <label htmlFor={fieldId(FIELD_ID.secret)} className={labelClass}>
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
          {...describe("secret", secretComplaint)}
          type={showSecret ? "text" : "password"}
          value={secret}
          onChange={edit("secret", setSecret)}
          placeholder="EL1tVxAj…"
          autoComplete="off"
          spellCheck={false}
        />
        {hintFor(
          "secret",
          secretComplaint,
          <>
            Stored in PayPal Emulator&apos;s own data directory, readable only
            by you. Never sent anywhere except PayPal.
          </>,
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
          placeholder="sb-xxxxx@business.example.com"
          autoComplete="off"
          aria-describedby={fieldId("account-email-hint")}
        />
        {/* PayPal Emulator only stores and shows this address; nothing logs in with
            it. The second sentence is there because PayPal gives every
            developer two sandbox accounts, and approving an order as the
            business one fails on PayPal's side with nothing in PayPal Emulator to
            say why (#1029). The page is named by its nav label, so a rename
            of that page (#863) renames it here too. */}
        <FieldHint id={fieldId("account-email-hint")}>
          The business sandbox account this app belongs to, shown on the{" "}
          {navLabel("sandboxes")} page. Buyers approve orders with the personal
          sandbox account, not this one.
        </FieldHint>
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

      {/* The server's words, unedited — see the file comment. The button
          points at it, so it is read again when focus returns to the button. */}
      {error && (
        <InlineError id={errorId} role="alert">
          {error}
        </InlineError>
      )}

      <div className="flex items-center gap-3 pt-1">
        <Button
          type="submit"
          variant="primary"
          size={dense ? "md" : "lg"}
          disabled={isPending}
          aria-describedby={error ? errorId : undefined}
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
