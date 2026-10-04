import {
  MATRIX_BY_FAMILY,
  MATRIX_COLUMNS,
  cellSpans,
  matrixCells,
} from "@/lib/emulator/compatibility-matrix";

/**
 * The compatibility evidence matrix, rendered from
 * lib/emulator/compatibility-matrix.ts: one table per PayPal API, one row per
 * operation the emulator serves, and every cell the words that module answers.
 * Nothing is formatted here that the module does not already say, so the page
 * and tests/unit/emulator-compatibility-matrix.test.ts cannot disagree: the
 * one piece of markup, a backticked code span in the evidence prose, is split
 * out by the module's `cellSpans` and only drawn here (#725).
 *
 * The classes mirror the `h2`/`table`/`code` mappings in `mdx-components.tsx`,
 * the way components/docs/feature-matrix.tsx does: this sits inside an MDX
 * page, and a raw `<table>` gets none of them. Each table is tied to its heading
 * with `aria-labelledby`, and the operation is the row's own header, so a
 * screen reader announces "POST /v2/checkout/orders" before reading a cell
 * rather than leaving six unlabelled strings in a row.
 */
export function CompatibilityMatrix() {
  return (
    <>
      {MATRIX_BY_FAMILY.map(({ family, rows }) => {
        const id = slug(family);
        return (
          <section key={family}>
            <h2
              id={id}
              className="mt-10 border-b border-zinc-800 pb-2 text-lg font-semibold text-zinc-100"
            >
              {family}
            </h2>
            {/*
             * Six evidence columns are wider than the article, so this really
             * does scroll sideways: `tabIndex` and the region role are what
             * make that scroll reachable without a mouse, which axe fails a
             * page for (scrollable-region-focusable, serious).
             */}
            <div
              role="region"
              aria-labelledby={id}
              tabIndex={0}
              className="mt-4 overflow-x-auto rounded-lg border border-zinc-800 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500"
            >
              <table className="w-full text-sm" aria-labelledby={id}>
                <thead className="bg-zinc-900">
                  <tr>
                    {MATRIX_COLUMNS.map((column) => (
                      <th
                        key={column}
                        scope="col"
                        className="border-b border-zinc-800 px-4 py-2.5 text-left text-xs font-medium text-zinc-400"
                      >
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const [operation, ...cells] = matrixCells(row);
                    return (
                      <tr key={row.operation}>
                        <th
                          scope="row"
                          className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-left text-xs font-medium whitespace-nowrap text-zinc-200"
                        >
                          <code>{operation}</code>
                        </th>
                        {cells.map((cell, index) => (
                          <td
                            key={MATRIX_COLUMNS[index + 1] ?? index}
                            className="border-b border-zinc-800/60 px-4 py-2.5 align-top text-xs text-zinc-400"
                          >
                            {cellSpans(cell).map((span, spanIndex) =>
                              span.kind === "code" ? (
                                <code
                                  key={spanIndex}
                                  className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[0.85em] text-zinc-200"
                                >
                                  {span.text}
                                </code>
                              ) : (
                                span.text
                              ),
                            )}
                          </td>
                        ))}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </>
  );
}

function slug(family: string): string {
  return family
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
