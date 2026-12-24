import { describe, expect, it } from "vitest";
import { lineState, lineWords } from "./lineState";

type Input = Parameters<typeof lineState>[0];

const at = (over: Partial<Input> = {}) =>
  lineState({
    spv: { ok: true, tip: 512_340, checked: 20_444, reason: "" },
    spvProofs: { checked: 3, proven: 3 },
    tipDrift: null,
    maxTipDrift: 2,
    refreshError: "",
    reloadMissed: false,
    historyMissing: false,
    ...over,
  });

const FAILED = { ok: false, tip: 0, checked: 0, reason: "the server did not answer the check" };

describe("lineState", () => {
  it("is verified, with the block, when the chain passed, every proof held and the refresh worked", () => {
    expect(at()).toEqual({ kind: "verified", tip: 512_340 });
    expect(lineWords(at())).toBe("Chain verified to block 512,340");
    expect(lineWords(at({ spvProofs: { checked: 0, proven: 0 } }))).toBe("Chain verified to block 512,340");
  });

  it("is checking until a first check has finished, and while a passed chain has no proofs yet", () => {
    expect(lineWords(at({ spv: null, spvProofs: null }))).toBe("Checking the chain…");
    expect(lineWords(at({ spvProofs: null }))).toBe("Checking the chain…");
  });

  it("is not verified when the chain failed, or one proof failed", () => {
    const failedChain = at({ spv: FAILED, spvProofs: null });
    expect(failedChain).toEqual({ kind: "off", cause: "unverified" });
    expect(lineWords(failedChain)).toBe("Not verified");
    expect(lineWords(at({ spvProofs: { checked: 3, proven: 2 } }))).toBe("Not verified");
  });

  it("is not refreshed when the last refresh failed, also before any check", () => {
    const refreshError = "the last refresh failed";
    expect(at({ refreshError })).toEqual({ kind: "off", cause: "stale" });
    expect(lineWords(at({ refreshError }))).toBe("Not refreshed");
    expect(lineWords(at({ refreshError, spv: null, spvProofs: null }))).toBe("Not refreshed");
  });
});
