import { describe, expect, it } from "vitest";
import { pickCheckPositions, wordsMatch } from "./backupCheck";

describe("backup check", () => {
  it("asks for three different words, in order, from the whole phrase", () => {
    for (let i = 0; i < 200; i++) {
      const p = pickCheckPositions(12);
      expect(p).toHaveLength(3);
      expect(new Set(p).size).toBe(3);
      expect([...p].sort((a, b) => a - b)).toEqual(p);
      expect(p.every((n) => n >= 0 && n < 12)).toBe(true);
    }
  });

  it("matches the words at those positions, ignoring case and spaces only", () => {
    const words = "abandon ability able about above absent absorb abstract absurd abuse access accident".split(" ");
    expect(wordsMatch(words, [0, 5, 11], ["abandon", " Absent ", "ACCIDENT"])).toBe(true);
    expect(wordsMatch(words, [0, 5, 11], ["abandon", "absent", "access"])).toBe(false);
    expect(wordsMatch(words, [0, 5, 11], ["abandon", "absent"])).toBe(false);
  });
});
