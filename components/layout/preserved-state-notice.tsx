import { basename } from "node:path";
import { preservedStateFile } from "@/lib/state-store";

/**
 * Tells the developer, in the BROWSER, that their unreadable `state.json` was
 * moved aside rather than lost.
 *
 * `readState()` renames a corrupt state file to
 * `state.json.corrupt-<timestamp>` before anything can overwrite it, which is
 * what stops one hand-edited trailing comma from destroying every stored
 * sandbox profile. But the only account of that rename was a `console.error`
 * in the terminal running `next dev`: on screen, a preserved file and the
 * original data-loss bug looked identical — a first-run wizard with the
 * developer's sandbox apparently gone. This is the sentence that separates
 * "PayPal Emulator ate my credentials" from "PayPal Emulator told me where they went".
 *
 * A Server Component because the fact lives in the store's module state, and
 * both surfaces that mount it (the first-run wizard's layout and the
 * dashboard shell) are the nearest servers to a developer who has just been
 * sent to one of them. Renders nothing in the overwhelmingly common case of
 * a state file that read fine, and stops rendering once the preserved file
 * has been renamed back.
 *
 * A named landmark for the same reason the data-source strip is one: it sits
 * above `<main>`, outside every other landmark (axe: region).
 */
export function PreservedStateNotice() {
  const preserved = preservedStateFile();
  if (!preserved) return null;

  return (
    <div
      role="region"
      aria-label="Preserved state file"
      className="flex items-start gap-3 border-b border-amber-900/40 bg-amber-950/20 px-5 py-2.5"
    >
      {/* Warning triangle */}
      <svg
        width="13"
        height="13"
        viewBox="0 0 16 16"
        fill="none"
        aria-hidden
        className="mt-0.5 flex-shrink-0 text-amber-400"
      >
        <path
          d="M8 2.5 14.5 13.5h-13L8 2.5ZM8 6.5v3M8 11.5v.5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <p className="text-xs text-amber-300/90">
        <span className="font-semibold">
          Your state.json could not be read.
        </span>{" "}
        PayPal Emulator preserved it as{" "}
        {/* The full path is in the server console; here it would wrap over two
            lines, so the title carries it for the developer whose data dir is
            not the default .paypal-emulator (subscriber-actions.tsx precedent). */}
        <span className="font-mono text-amber-200" title={preserved}>
          {basename(preserved)}
        </span>{" "}
        and started from an empty state, so your sandbox profiles are in that
        file and nowhere else. Fix its JSON and rename it back to{" "}
        <span className="font-mono text-amber-200">state.json</span> to get them
        back.
      </p>
    </div>
  );
}
