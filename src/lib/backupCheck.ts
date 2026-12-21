/**
 * The backup check: before a new wallet is saved, the user types back a few
 * words of its recovery phrase, so a phrase written down wrong (or not at all)
 * is caught while the funds are still zero.
 */

/** An unbiased random index below `n`, by rejection sampling. */
function randomIndex(n: number): number {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x1_0000_0000 / n) * n;
  do {
    crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return buf[0] % n;
}

/** Distinct 0-based positions of the words to ask for, in ascending order. */
export function pickCheckPositions(wordCount: number, count = 3): number[] {
  const picked = new Set<number>();
  while (picked.size < Math.min(count, wordCount)) picked.add(randomIndex(wordCount));
  return [...picked].sort((a, b) => a - b);
}

/** True when each answer is the phrase's word at its position. */
export function wordsMatch(words: string[], positions: number[], answers: string[]): boolean {
  return (
    answers.length === positions.length &&
    positions.every((p, i) => words[p] === answers[i].trim().toLowerCase())
  );
}
