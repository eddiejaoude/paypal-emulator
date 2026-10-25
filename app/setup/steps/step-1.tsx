import { IconExternal } from "@/app/setup/steps/step-icons";
import { StepHeading } from "@/app/setup/steps/step-heading";

/**
 * Step 2: create a PayPal app. Four instructions and a link out — nothing
 * on this step is PayPal Emulator's to do.
 */

export function Step1({
  headingRef,
}: {
  headingRef: React.Ref<HTMLHeadingElement>;
}) {
  return (
    <div className="space-y-6">
      <div>
        <StepHeading ref={headingRef}>Create a PayPal app</StepHeading>
        <p className="mt-2 text-sm text-zinc-400">
          PayPal Emulator needs an app to authenticate API requests. You&apos;ll
          create one (or use an existing one) in the PayPal Developer Dashboard.
        </p>
      </div>

      {/* A real list: each row is an <li>, so it is read with its position
          ("1 of 4"), and the drawn number is hidden because the <ol> already
          says it. */}
      <ol className="space-y-4">
        {[
          {
            step: "1",
            text: "Go to the PayPal Developer Dashboard",
            link: "https://developer.paypal.com/dashboard/",
            linkLabel: "developer.paypal.com/dashboard",
          },
          {
            // PayPal's own wording (developer.paypal.com/api/rest, "Get
            // client ID and client secret"): it names the page, not where
            // the link to it sits, because that moves between redesigns.
            step: "2",
            text: "Select Apps & Credentials. New accounts already have a Default Application under REST API apps, which you can use instead of the next two steps.",
          },
          {
            step: "3",
            text: 'Click Create App: give it a name like "PayPal Emulator"',
          },
          {
            step: "4",
            text: "Leave the type as Merchant and click Create App",
          },
        ].map((item) => (
          <li key={item.step} className="flex gap-4">
            <div
              aria-hidden="true"
              className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-800 text-xs font-medium text-zinc-400"
            >
              {item.step}
            </div>
            <div className="pt-0.5">
              <p className="text-sm text-zinc-300">{item.text}</p>
              {item.link && (
                <a
                  href={item.link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-1 flex items-center gap-1.5 text-xs text-zinc-400 underline underline-offset-2 hover:text-zinc-300"
                >
                  {item.linkLabel}
                  <IconExternal />
                </a>
              )}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}
