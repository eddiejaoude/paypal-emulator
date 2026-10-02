/**
 * `components/ui/scroll-to-fragment` — the fragment scroll the Subscriptions
 * page needs on the load its streamed redirect ends on (#716).
 *
 * The fragment is a string the user controls. subscriberRowHref
 * percent-encodes the id it puts there, so the decoded form has to find the
 * row; and `decodeURIComponent` throws URIError on a stray `%`, which inside
 * an effect would reach app/dashboard/error.tsx and replace the whole page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { ScrollToFragment } from "@/components/ui/scroll-to-fragment";

/** jsdom implements no scrolling; record which element was asked to scroll. */
const scrolled: Element[] = [];

beforeEach(() => {
  scrolled.length = 0;
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (
    this: Element,
  ) {
    scrolled.push(this);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  window.location.hash = "";
});

/** Mount with `hash` already on the URL, the way a document load arrives. */
function mount(hash: string, rowId: string) {
  window.location.hash = hash;
  return render(
    <>
      <table>
        <tbody>
          <tr id={rowId}>
            <td>row</td>
          </tr>
        </tbody>
      </table>
      <ScrollToFragment />
    </>,
  );
}

describe("ScrollToFragment", () => {
  it("scrolls the element the fragment names", () => {
    mount("#I-PAGER00150", "I-PAGER00150");

    expect(scrolled.map((el) => el.id)).toEqual(["I-PAGER00150"]);
  });

  it("finds an id the link percent-encoded", () => {
    mount(`#${encodeURIComponent("I-ÅB C")}`, "I-ÅB C");

    expect(scrolled.map((el) => el.id)).toEqual(["I-ÅB C"]);
  });

  it("does nothing, and does not throw, on a malformed fragment", () => {
    for (const hash of ["#%", "#%E0%A4%A", "#I-PAGER00150%"]) {
      const view = mount(hash, "I-PAGER00150");
      expect(scrolled, hash).toEqual([]);
      view.unmount();
    }
  });

  it("does nothing when the fragment is empty or names nothing", () => {
    for (const hash of ["", "#", "#I-NOT-ON-THIS-PAGE"]) {
      const view = mount(hash, "I-PAGER00150");
      expect(scrolled, hash).toEqual([]);
      view.unmount();
    }
  });
});
