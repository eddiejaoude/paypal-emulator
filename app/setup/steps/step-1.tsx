import { IconExternal } from "@/app/setup/steps/step-icons";

/**
 * Step 2: create a PayPal app. Four instructions and a link out — nothing
 * on this step is Studio's to do.
 */

export function Step1() {
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-50">
          Create a PayPal app
        </h1>
        <p className="mt-2 text-sm text-zinc-400">
          PayPal Studio needs an app to authenticate API requests. You&apos;ll
          create one (or use an existing one) in the PayPal Developer Dashboard.
        </p>
      </div>

      <ol className="space-y-4">
        {[
          {
            step: "1",
            text: "Go to the PayPal Developer Dashboard",
            link: "https://developer.paypal.com/dashboard/",
            linkLabel: "developer.paypal.com/dashboard",
          },
          {
            step: "2",
            text: "Select Apps & Credentials from the sidebar",
          },
          {
            step: "3",
            text: 'Click Create App — give it a name like "PayPal Studio"',
          },
          {
            step: "4",
            text: "Leave the type as Merchant and click Create App",
          },
        ].map((item) => (
          <div key={item.step} className="flex gap-4">
            <div className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-zinc-700 bg-zinc-800 text-xs font-medium text-zinc-400">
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
          </div>
        ))}
      </ol>
    </div>
  );
}
