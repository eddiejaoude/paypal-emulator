import type { MDXComponents } from "mdx/types";
import Link from "next/link";

/**
 * Global MDX component mapping — styles the /docs pages to match Studio's
 * zinc dark theme without a typography plugin. Required by @next/mdx with
 * the App Router.
 */

const components: MDXComponents = {
  h1: (props) => (
    <h1
      className="text-2xl font-semibold tracking-tight text-zinc-50"
      {...props}
    />
  ),
  h2: (props) => (
    <h2
      className="mt-10 border-b border-zinc-800 pb-2 text-lg font-semibold text-zinc-100"
      {...props}
    />
  ),
  h3: (props) => (
    <h3 className="mt-8 text-base font-semibold text-zinc-200" {...props} />
  ),
  p: (props) => (
    <p className="mt-4 text-sm leading-relaxed text-zinc-400" {...props} />
  ),
  a: ({ href, ...props }) =>
    href?.startsWith("/") ? (
      <Link
        href={href}
        className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
        {...props}
      />
    ) : (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="text-blue-400 underline underline-offset-2 hover:text-blue-300"
        {...props}
      />
    ),
  ul: (props) => (
    <ul
      className="mt-4 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-zinc-400"
      {...props}
    />
  ),
  ol: (props) => (
    <ol
      className="mt-4 list-decimal space-y-1.5 pl-5 text-sm leading-relaxed text-zinc-400"
      {...props}
    />
  ),
  li: (props) => <li className="marker:text-zinc-600" {...props} />,
  strong: (props) => (
    <strong className="font-semibold text-zinc-200" {...props} />
  ),
  code: (props) => (
    <code
      className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[0.85em] text-zinc-200"
      {...props}
    />
  ),
  // tabIndex 0: a long snippet scrolls sideways, and a scrollable region
  // that cannot take focus cannot be scrolled from the keyboard at all
  // (axe: scrollable-region-focusable, serious).
  pre: (props) => (
    <pre
      tabIndex={0}
      className="mt-4 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-4 font-mono text-xs leading-relaxed text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 [&_code]:bg-transparent [&_code]:p-0"
      {...props}
    />
  ),
  table: (props) => (
    <div className="mt-4 overflow-x-auto rounded-lg border border-zinc-800">
      <table className="w-full text-sm" {...props} />
    </div>
  ),
  thead: (props) => <thead className="bg-zinc-900" {...props} />,
  th: (props) => (
    <th
      className="border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400"
      {...props}
    />
  ),
  td: (props) => (
    <td
      className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs text-zinc-400"
      {...props}
    />
  ),
  blockquote: (props) => (
    <blockquote
      className="mt-4 border-l-2 border-violet-800 bg-violet-950/20 py-2 pl-4 pr-3 text-sm text-zinc-400 [&_p]:mt-0"
      {...props}
    />
  ),
  hr: () => <hr className="mt-8 border-zinc-800" />,
};

export function useMDXComponents(): MDXComponents {
  return components;
}
