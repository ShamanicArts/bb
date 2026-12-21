import { describe, expect, it } from "vitest";
import { toAiServiceFailure } from "./failure.js";

describe("Codex transport diagnostics", () => {
  it("preserves a connection failure code across the host RPC boundary", () => {
    const cause = Object.assign(new Error("socket reset"), {
      code: "ECONNRESET",
    });
    const result = toAiServiceFailure(new TypeError("fetch failed", { cause }));
    expect(result).toEqual({
      ok: false,
      code: "request_failed",
      message: "fetch failed (ECONNRESET)",
    });
  });
});
