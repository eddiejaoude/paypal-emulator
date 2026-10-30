import Link from "next/link";
import { fmtDateTimeFull } from "@/lib/format";
import { apiLogFilterHref } from "@/lib/request-filters";
import type { AnswerSource } from "@/lib/resource-json";

/**
 * Where an answer on an object page came from, in one line: the emulator's
 * handler, read now, or the newest call the recording proxy stored, with
 * when and a link to it. Shared by the Resource JSON tab and the
 * subscription page's Transactions section, so every object page words it
 * the same way (#1218, #1223).
 */
export function AnswerSourceLine({
  source,
  operation,
}: {
  source: Exclude<AnswerSource, { kind: "none" }>;
  operation: string;
}) {
  if (source.kind === "emulator") {
    return (
      <>
        The emulator&apos;s answer to{" "}
        <span className="font-mono text-zinc-300">{operation}</span> for this
        id, read now.
      </>
    );
  }
  return (
    <>
      The newest recorded answer to{" "}
      <span className="font-mono text-zinc-300">{operation}</span>, from{" "}
      <time dateTime={source.recordedAt}>
        {fmtDateTimeFull(source.recordedAt)}
      </time>
      .{" "}
      <Link
        href={apiLogFilterHref({ log: source.logId })}
        className="text-blue-400 underline-offset-2 hover:text-blue-300 hover:underline"
      >
        Open the recorded call
      </Link>
    </>
  );
}
