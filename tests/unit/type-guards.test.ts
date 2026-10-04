import { describe, expect, it } from "vitest";
import { isRecord } from "@/lib/type-guards";

describe("isRecord", () => {
  it("separates an object that can be indexed from everything else", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});
