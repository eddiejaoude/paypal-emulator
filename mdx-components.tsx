import type { MDXComponents } from "mdx/types";
import Link from "next/link";
import {
  isValidElement,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import { CopyButton } from "@/components/ui/copy-button";
import { tokenizeFence } from "@/lib/highlight";
import { headingSlug } from "@/lib/heading-slug.mjs";
import { isLocalOnlyRoute, withBasePath } from "@/lib/docs-site.mjs";
import { Highlighted } from "@/components/ui/code-block";
import { DocsScreenshot } from "@/components/docs/docs-screenshot";

/**
 * Global MDX component mapping — styles the /docs pages to match PayPal Emulator's
 * zinc dark theme without a typography plugin. Required by @next/mdx with
 * the App Router.
 */

const H3_CLASS = "mt-8 text-base font-semibold text-zinc-200";
const LINK_CLASS =
  "text-blue-400 underline underline-offset-2 hover:text-blue-300";

const components: MDXComponents = {
  h1: anchoredHeading(
    "h1",
    "text-2xl font-semibold tracking-tight text-zinc-50",
  ),
  h2: anchoredHeading(
    "h2",
    "mt-10 border-b border-zinc-800 pb-2 text-lg font-semibold text-zinc-100",
  ),
  h3: anchoredHeading("h3", H3_CLASS),
  // No docs page goes deeper than h3 today. These exist so that the first
  // one that does still gets the id `check:docs` already accepts links to,
  // and reads as a subsection rather than as unstyled body text.
  h4: anchoredHeading("h4", H3_CLASS),
  h5: anchoredHeading("h5", H3_CLASS),
  h6: anchoredHeading("h6", H3_CLASS),
  p: (props) => (
    <p className="mt-4 text-sm leading-relaxed text-zinc-400" {...props} />
  ),
  // Three kinds of target. A route inside PayPal Emulator goes through `Link` for a
  // client navigation. An in-page `#anchor` stays a plain same-tab `<a>`: it
  // used to fall through to the external branch, so it opened a copy of the
  // page in a new tab instead of scrolling this one (#677). Anything else
  // leaves PayPal Emulator, so it gets its own tab.
  //
  // On the public docs site a link into the local app keeps its words and
  // loses its target (#1434).
  a: ({ href, ...props }) => {
    if (href?.startsWith("/")) {
      if (isLocalOnlyRoute(href)) return <span {...props} />;
      return <Link href={href} className={LINK_CLASS} {...props} />;
    }
    if (href?.startsWith("#")) {
      return <a href={href} className={LINK_CLASS} {...props} />;
    }
    return (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className={LINK_CLASS}
        {...props}
      />
    );
  },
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
  // A fenced block is something a reader is meant to run, so it carries the
  // same copy chip every other snippet surface in PayPal Emulator does, in the same
  // header row those use (components/ui/snippet-card.tsx, the Settings cURL
  // card). The chip is the only client island on a docs page: the block
  // itself stays server rendered, and the text it copies is read off the
  // children below.
  //
  // The row, rather than a chip floated over the code: a docs block scrolls
  // sideways, so an overlaid chip sits on top of whatever has scrolled under
  // it — measured on /docs/examples/nextjs-checkout, where it hid the tail of
  // the `PAYPAL_EMULATOR_FORWARD_URL` command.
  //
  // tabIndex 0: a long snippet scrolls sideways, and a scrollable region that
  // cannot take focus cannot be scrolled from the keyboard at all (axe:
  // scrollable-region-focusable, serious).
  //
  // The fence's word is what picks the dialect (`tokenizeFence`), and a word
  // the highlighter does not know leaves the block uncoloured rather than
  // guessing: a YAML key painted as a shell variable teaches the reader
  // something untrue. The `<code>` element is rendered here rather than
  // passing `children` through, because the tokens replace the block's single
  // text node — the copy chip above still reads the text off `children`, so
  // what is copied is the fence's own source either way.
  pre: ({ children, ...props }) => {
    const lang = snippetLang(children);
    const code = textOf(children);
    return (
      <div className="mt-4 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-2">
          <span className="font-mono text-[11px] text-zinc-400">{lang}</span>
          <CopyButton text={code} label="Copy" />
        </div>
        <pre
          tabIndex={0}
          className="overflow-x-auto p-4 font-mono text-xs leading-relaxed text-zinc-300 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
          {...props}
        >
          <code>
            <Highlighted tokens={tokenizeFence(code, lang)} />
          </code>
        </pre>
      </div>
    );
  },
  // tabIndex 0 for the reason the code block above has it: at phone width a
  // wide table scrolls sideways inside this wrapper, and a scrollable region
  // that cannot take focus cannot be scrolled from the keyboard (axe:
  // scrollable-region-focusable, serious, on seven docs pages at the
  // Pixel 7 width before this).
  table: (props) => (
    <div
      tabIndex={0}
      className="mt-4 overflow-x-auto rounded-lg border border-zinc-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
    >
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
  // Every Markdown image in the docs is a generated screenshot (#1428,
  // scripts/docs-screenshots), and tests/unit/docs-screenshots.test.ts holds
  // every `![...](...)` to that. So each one has the one known size, which
  // reserves its space before it loads, and each opens at full size, where
  // its text is readable. A video is a <DemoVideo>, not an image. The path is
  // given the docs site's base path here, on the server, because the
  // screenshot component runs in the browser, where that is unknown (#1434).
  img: ({ src, alt }) => (
    <DocsScreenshot src={withBasePath(String(src))} alt={alt ?? ""} />
  ),
};

type HeadingTag = "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

/**
 * A docs heading that carries the `id` its `#anchor` links land on (#677).
 *
 * MDX hands this mapping the rendered children, not the Markdown source, so
 * the id is slugged from their text. `headingSlug` is the same function
 * `check:docs` runs over the source to accept or reject a link, which is what
 * keeps the gate and the served page agreeing about every anchor. An `id`
 * written on the heading itself still wins, because `props` spreads last.
 */
function anchoredHeading(Tag: HeadingTag, className: string) {
  return function AnchoredHeading({
    children,
    ...props
  }: ComponentPropsWithoutRef<HeadingTag>) {
    return (
      <Tag id={headingSlug(textOf(children))} className={className} {...props}>
        {children}
      </Tag>
    );
  };
}

/**
 * The plain text a rendered MDX subtree holds: what a fenced block's copy
 * chip writes, and what a heading's anchor is slugged from.
 *
 * Read off the rendered children rather than from the MDX source, because
 * the mapping above is all this file is handed. It walks the tree because it
 * has to: a highlighted block is nested spans, one per token (#400), a
 * heading can hold inline code or a link, and a fence in a dialect the router
 * does not know is still one bare string.
 */
function textOf(node: ReactNode): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return "";
}

/**
 * The fence's language, for the header row: `` ```bash `` reaches this file
 * only as `class="language-bash"` on the inner `code`. Seven of the fences
 * across the docs declare nothing, and those get an empty label rather than
 * an invented one.
 */
function snippetLang(node: ReactNode): string {
  const child = Array.isArray(node) ? node[0] : node;
  if (!isValidElement<{ className?: string }>(child)) return "";
  return /language-([\w-]+)/.exec(child.props.className ?? "")?.[1] ?? "";
}

export function useMDXComponents(): MDXComponents {
  return components;
}
