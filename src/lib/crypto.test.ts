import { describe, expect, it } from "vitest";
import { decryptPayload, encryptPayload } from "./crypto";
import { TEST_MNEMONIC } from "../test/fixtures";

const PASSWORD = "a long enough test password";

describe("vault", () => {
  it("opens with the right password", async () => {
    const blob = await encryptPayload({ mnemonic: TEST_MNEMONIC, coinType: 512 }, PASSWORD);
    await expect(decryptPayload(blob, PASSWORD)).resolves.toMatchObject({ mnemonic: TEST_MNEMONIC });
  });

  it.each([1, 1_000, 1e12, Number.NaN])(
    "refuses a stored iteration count of %s instead of using it",
    async (iterations) => {
      const blob = await encryptPayload({ mnemonic: TEST_MNEMONIC, coinType: 512 }, PASSWORD);
      const started = Date.now();
      await expect(decryptPayload({ ...blob, iterations }, PASSWORD)).rejects.toThrow(/damaged/);
      expect(Date.now() - started).toBeLessThan(2000);
    },
  );
});
