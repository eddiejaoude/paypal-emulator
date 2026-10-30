import { CopyButton } from "@/components/ui/copy-button";
import { EmptyPanel } from "@/components/ui/empty-state";
import { ExpandJsonButton, JsonBlock } from "@/components/ui/json-view";
import { SectionLabel } from "@/components/ui/section-label";

interface Props {
  /** What the JSON is, for its heading and accessible names: "Subscription". */
  title: string;
  /** The call whose answer this is: `GET /v1/billing/subscriptions/{id}`. */
  operation: string;
  /** The body, pretty-printed; null when there is none to show. */
  json: string | null;
  /**
   * One line saying where the body came from: the emulator's answer, or a
   * recorded response and when it was recorded.
   */
  source: React.ReactNode;
  /** Shown in place of the body when `json` is null. */
  empty: { message: string; hint?: React.ReactNode };
}

/**
 * A resource's JSON as the developer's app receives it, with the call that
 * returns it and where this copy came from (#1218).
 *
 * Shared by every object page that offers a Resource JSON tab: the
 * subscription page first, then the object inspector (#1223), so the label,
 * the copy control and the empty state read the same on each. The page owns
 * the reading (an emulator handler, a recorded response); this owns how it
 * is shown.
 *
 * One copy control, and it copies the bytes shown: the overlay Expand opens
 * has none of its own (components/ui/json-view.tsx says why).
 */
export function ResourceJsonPanel({
  title,
  operation,
  json,
  source,
  empty,
}: Props) {
  return (
    <section
      aria-label={`${title} JSON`}
      className="rounded-lg border border-zinc-800 bg-zinc-950"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 px-4 py-2.5">
        <SectionLabel as="h2" className="font-mono normal-case tracking-normal">
          {operation}
        </SectionLabel>
        {json !== null && (
          <div className="flex items-center gap-2">
            <ExpandJsonButton text={json} title={`${title} JSON`} />
            <CopyButton text={json} label="Copy JSON" />
          </div>
        )}
      </div>
      <p className="border-b border-zinc-800 px-4 py-2.5 text-xs text-zinc-400">
        {source}
      </p>
      {json !== null ? (
        <JsonBlock
          text={json}
          label={`${title} JSON`}
          // A fixed cap, not a viewport-relative one: the block scrolls on
          // its own at any window size, and Expand is there for the rest.
          className="max-h-[32rem] overflow-auto px-4 py-3 text-xs"
        />
      ) : (
        <div className="p-4">
          <EmptyPanel message={empty.message} hint={empty.hint} />
        </div>
      )}
    </section>
  );
}
