import { tokenizeTs, type TokenType } from "@/lib/catalog/highlight";
import { diffLines } from "@/lib/catalog/diff-lines";

const TOKEN_CLASS: Record<TokenType, string> = {
  comment: "text-zinc-500 italic",
  string: "text-emerald-400",
  number: "text-amber-300",
  keyword: "text-violet-400",
  fn: "text-blue-400",
  punct: "text-zinc-500",
  plain: "text-zinc-300",
};

/** Syntax-highlighted spans for one line of code (never empty — keeps height). */
function LineTokens({ text }: { text: string }) {
  const tokens = tokenizeTs(text);
  if (tokens.length === 0) return <>{" "}</>;
  return (
    <>
      {tokens.map((t, i) => (
        <span key={i} className={TOKEN_CLASS[t.type]}>
          {t.text}
        </span>
      ))}
    </>
  );
}

interface Props {
  code: string;
  /**
   * The previously-saved code. When provided and different from `code`, the
   * block renders a line diff (added/removed) instead of a plain listing —
   * showing exactly what Save would write.
   */
  prev?: string;
  /** Extra classes for the container (sizing, scroll). */
  className?: string;
}

const CONTAINER =
  "overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 text-xs leading-relaxed";

/**
 * Syntax-highlighted code block. Pass `prev` to show unsaved edits as a diff.
 * Dependency-free — highlighting and diffing are local (lib/catalog).
 */
export function CodeBlock({ code, prev, className = "" }: Props) {
  const isDiff = prev != null && prev !== code;

  if (!isDiff) {
    const tokens = tokenizeTs(code);
    return (
      <pre className={`${CONTAINER} p-4 ${className}`}>
        <code className="font-mono">
          {tokens.map((t, i) => (
            <span key={i} className={TOKEN_CLASS[t.type]}>
              {t.text}
            </span>
          ))}
        </code>
      </pre>
    );
  }

  const lines = diffLines(prev, code);
  return (
    <div className={`${CONTAINER} p-2 font-mono ${className}`}>
      {lines.map((line, i) => {
        const bg =
          line.type === "add"
            ? "bg-emerald-950/40"
            : line.type === "del"
              ? "bg-red-950/40"
              : "";
        const gutter =
          line.type === "add"
            ? "text-emerald-500"
            : line.type === "del"
              ? "text-red-500"
              : "text-zinc-700";
        const sym = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
        return (
          <div key={i} className={`flex ${bg}`}>
            <span
              aria-hidden
              className={`w-5 shrink-0 select-none text-center ${gutter}`}
            >
              {sym}
            </span>
            <span
              className={`whitespace-pre ${line.type === "del" ? "opacity-70" : ""}`}
            >
              <LineTokens text={line.text} />
            </span>
          </div>
        );
      })}
    </div>
  );
}
