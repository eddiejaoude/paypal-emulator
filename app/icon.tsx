import { ImageResponse } from "next/og";

export const size = { width: 32, height: 32 };
export const contentType = "image/png";
// The same 32px image on every request, so it is drawn once at build time;
// a static export, the docs site's (#1434), refuses a route that is not.
export const dynamic = "force-static";

/**
 * Generates the favicon as a PNG.
 * Next.js injects <link rel="icon" href="/icon"> into <head>, which browsers
 * prefer over the static favicon.ico lookup.
 *
 * Design: >_ terminal prompt on zinc-950 background — no trademark conflicts.
 */
export default function Icon() {
  return new ImageResponse(
    <div
      style={{
        width: 32,
        height: 32,
        background: "#18181b",
        borderRadius: 7,
        border: "1.5px solid #3f3f46",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <svg width="20" height="14" viewBox="0 0 20 14" fill="none">
        {/* > chevron */}
        <path
          d="M1 1.5L6.5 7L1 12.5"
          stroke="#e4e4e7"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {/* _ underline */}
        <path
          d="M9.5 12.5H19"
          stroke="#e4e4e7"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    </div>,
    size,
  );
}
