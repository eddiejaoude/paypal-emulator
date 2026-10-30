import type { Metadata } from "next";
import { InspectNotFound } from "./inspect-views";

export const metadata: Metadata = { title: "Inspect" };

/**
 * `/dashboard/inspect` with no id (#1223): the empty id is refused like any
 * other the pattern refuses, with no lookup, and the page says how to give
 * one.
 */
export default function InspectWithoutId() {
  return <InspectNotFound id="" mentions={null} />;
}
