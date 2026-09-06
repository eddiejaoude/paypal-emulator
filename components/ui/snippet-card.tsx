import { CopyButton } from "@/components/ui/copy-button";
import { Highlighted } from "@/components/ui/code-block";
import { tokenizeSnippet, type SnippetLang } from "@/lib/highlight";

/**
 * A hand-written snippet a developer is meant to copy: the file it belongs in
 * as a label, a copy button, and the code highlighted below.
 *
 * Distinct from {@link CodeBlock}, which shows a file Studio itself generated
 * and can render it as a diff. The two used to share a name and a highlighter
 * (#188); what they actually share is the token vocabulary, which is now
 * `Highlighted`.
 */
export function SnippetCard({
  code,
  label,
  lang = "ts",
}: {
  code: string;
  /** The file the snippet goes in, e.g. `.env` — shown, and worth showing. */
  label: string;
  lang?: SnippetLang;
}) {
  return (
    <div className="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-1.5">
        <span className="font-mono text-[11px] text-zinc-400">{label}</span>
        <CopyButton text={code} label="Copy" />
      </div>
      <pre className="overflow-x-auto p-3.5 text-xs leading-relaxed text-zinc-300">
        <code>
          <Highlighted tokens={tokenizeSnippet(code, lang)} />
        </code>
      </pre>
    </div>
  );
}
