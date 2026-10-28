import { StepHeading } from "@/app/setup/steps/step-heading";
import { CredentialProfileForm } from "@/components/dashboard/credential-profile-form";

/**
 * Step 3: add the sandbox. The wizard's only step that changes anything, and
 * it changes it through the SAME component Settings mounts — the form
 * validates, exchanges the credentials for a real sandbox token and persists
 * the profile itself, so this step owns nothing but the words above it.
 *
 * `activateAsDataSource` is set here and nowhere else: the very first sandbox
 * a developer adds is the one they want to be looking at, so saving it also
 * flips PayPal Emulator out of "never chosen" and into sandbox. A profile added later
 * from Settings only becomes active — by then the offline/sandbox choice is
 * theirs to make explicitly.
 */

export function Step2({
  headingRef,
  onSaved,
  footer,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
  onSaved: (result: { profileId: string; appId: string | null }) => void;
  /** The wizard's "Start offline instead" escape, under the submit row. */
  footer: React.ReactNode;
}) {
  return (
    <div className="space-y-6">
      <div>
        {/* Focus lands here, not on the form's Name field: the form still
            autofocuses Name when it mounts, and the wizard's step-change
            effect runs after that and moves focus up to this heading, so the
            step is announced before the fields are (#844). Turning the
            form's autofocus off here instead is #909. */}
        <StepHeading ref={headingRef}>Add your sandbox</StepHeading>
        <p className="mt-2 text-sm text-zinc-400">
          From your app page in the Developer Dashboard, open the{" "}
          <span className="font-medium text-zinc-300">Sandbox</span> tab and
          copy the Client ID and Client Secret. PayPal Emulator checks them
          against PayPal&apos;s sandbox before it saves anything.
        </p>
      </div>

      {/* Environment — PayPal Emulator is sandbox-only, so this is a statement, not a
          choice. It stays on screen because the commonest way to fail this
          step is to copy from the Live tab. */}
      <div>
        <p className="mb-1.5 block text-xs font-medium text-zinc-400">
          Environment
        </p>
        <div className="flex items-center gap-2 rounded-md border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-200">
          Sandbox
          <span className="ml-auto text-xs font-normal text-zinc-400">
            PayPal Emulator never targets live
          </span>
        </div>
      </div>

      <CredentialProfileForm
        activateAsDataSource
        onSaved={onSaved}
        footer={footer}
      />
    </div>
  );
}
