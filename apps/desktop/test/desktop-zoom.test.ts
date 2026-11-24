import { describe, expect, it } from "vitest";
import {
  nextZoomFactor,
  resolveDesktopZoomShortcut,
} from "../src/desktop-zoom.js";

describe("resolveDesktopZoomShortcut", () => {
  it.each([false, true])("uses the platform modifier (mac: %s)", (isMac) => {
    const input = {
      key: "=",
      alt: false,
      control: !isMac,
      meta: isMac,
      shift: false,
    };
    expect(resolveDesktopZoomShortcut(input, isMac)).toBe("in");
    expect(
      resolveDesktopZoomShortcut({ ...input, key: "+", shift: true }, isMac),
    ).toBe("in");
    expect(resolveDesktopZoomShortcut({ ...input, key: "-" }, isMac)).toBe(
      "out",
    );
    expect(resolveDesktopZoomShortcut({ ...input, key: "0" }, isMac)).toBe(
      "reset",
    );
    expect(
      resolveDesktopZoomShortcut(
        { ...input, control: isMac, meta: !isMac },
        isMac,
      ),
    ).toBeNull();
    expect(
      resolveDesktopZoomShortcut({ ...input, alt: true }, isMac),
    ).toBeNull();
    expect(
      resolveDesktopZoomShortcut({ ...input, key: "0", shift: true }, isMac),
    ).toBeNull();
  });
});

describe("nextZoomFactor", () => {
  it("clamps between 50 and 300 percent", () => {
    expect(nextZoomFactor(0.5, "out")).toBe(0.5);
    expect(nextZoomFactor(3, "in")).toBe(3);
    expect(nextZoomFactor(0.3, "in")).toBe(0.5);
  });

  it("snaps an off-grid factor onto the 10 percent grid", () => {
    expect(nextZoomFactor(1.0954451150103321, "in")).toBe(1.2);
    expect(nextZoomFactor(0.9999999999999999, "in")).toBe(1.1);
  });
});
