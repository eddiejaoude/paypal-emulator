import Link from "next/link";
import { FEATURES_BY_AREA } from "@/lib/features";
import { headingSlug } from "@/lib/heading-slug.mjs";
import { isLocalOnlyRoute } from "@/lib/docs-site.mjs";

/**
 * The full feature matrix, rendered from `lib/features.ts` — the same list the
 * landing page's grid is a subset of, so the homepage cannot advertise a
 * feature this page has never heard of.
 *
 * The classes mirror the `h2`/`table` mappings in `mdx-components.tsx`: this
 * component sits inside an MDX page, and a raw `<table>` gets none of them.
 * Section ids are set explicitly so the areas are linkable: these are JSX
 * `<h2>`s rendered by a component, which the `h2` mapping in
 * `mdx-components.tsx` (where Markdown headings get their ids) never sees.
 * They use the same `headingSlug` rule, so an area id is what a Markdown
 * heading with that text would get.
 */
export function FeatureMatrix() {
  return (
    <>
      {FEATURES_BY_AREA.map(({ area, features }) => (
        <section key={area}>
          <h2
            id={headingSlug(area)}
            className="mt-10 border-b border-zinc-800 pb-2 text-lg font-semibold text-zinc-100"
          >
            {area}
          </h2>
          <div className="mt-4 overflow-x-auto rounded-lg border border-zinc-800">
            <table className="w-full text-sm">
              <thead className="bg-zinc-900">
                <tr>
                  <th className="border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400">
                    Feature
                  </th>
                  <th className="border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400">
                    What it does
                  </th>
                  <th className="border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400">
                    Where
                  </th>
                </tr>
              </thead>
              <tbody>
                {features.map((f) => (
                  <tr key={f.title}>
                    <td className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs font-medium text-zinc-200">
                      {f.title}
                    </td>
                    <td className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs text-zinc-400">
                      {f.summary}
                    </td>
                    <td className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs">
                      {/* On the public docs site, where the dashboard is not
                          (#1434), the route still says where to look. */}
                      {isLocalOnlyRoute(f.href) ? (
                        <span className="whitespace-nowrap text-zinc-300">
                          {f.href}
                        </span>
                      ) : (
                        <Link
                          href={f.href}
                          className="whitespace-nowrap text-blue-400 underline underline-offset-2 hover:text-blue-300"
                        >
                          {f.href}
                        </Link>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ))}
    </>
  );
}
