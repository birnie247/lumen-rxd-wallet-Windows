import { describe, expect, it } from "vitest";
import { checkAddress } from "./address";
import { parseRecipient } from "./recipient";
import { OTHER_ADDRESS as ADDRESS, P2SH_ADDRESS } from "../test/fixtures";

const parse = (text: string) => parseRecipient(text, "mainnet");

/** Invalid, with a sentence that includes `part`. */
function expectInvalid(text: string, part = "") {
  const r = parse(text);
  expect(r.kind).toBe("invalid");
  if (r.kind === "invalid") {
    expect(r.reason).not.toBe("");
    expect(r.reason).toContain(part);
  }
}

describe("parseRecipient: addresses and radiant: links", () => {
  it.each([
    ["a bare address", ADDRESS],
    ["an address with spaces and a newline around it", `  ${ADDRESS}\n`],
    ["a radiant: link", `radiant:${ADDRESS}`],
    ["a RADIANT: link", `RADIANT:${ADDRESS}`],
    ["a link whose label and message are ignored", `Radiant:${ADDRESS}?label=Shop&message=hi`],
  ])("reads %s", (_, text) => {
    expect(parse(text)).toStrictEqual({ kind: "address", address: ADDRESS });
  });

  it.each([
    ["1.5", 150_000_000n],
    ["0.00000001", 1n],
  ])("reads amount=%s", (amount, photons) => {
    expect(parse(`radiant:${ADDRESS}?amount=${amount}`)).toStrictEqual({
      kind: "address",
      address: ADDRESS,
      amount: photons,
    });
  });

  it.each(["", "0", "abc", "-1", "1e3", "1,5", "1.123456789"])("refuses amount=%j", (amount) => {
    expectInvalid(`radiant:${ADDRESS}?amount=${amount}`);
  });

  it("refuses two amounts", () => {
    expectInvalid(`radiant:${ADDRESS}?amount=1&amount=2`);
  });

  it("refuses a req- parameter, saying the wallet does not understand it", () => {
    expectInvalid(`radiant:${ADDRESS}?req-foo=1`, "does not understand");
  });

  it.each([
    ["radiant: with nothing", "radiant:"],
    ["radiant://", `radiant://${ADDRESS}`],
    ["a link target with stray whitespace", `radiant: ${ADDRESS}`],
  ])("refuses %s", (_, text) => {
    expectInvalid(text);
  });
});

describe("parseRecipient: names", () => {
  const l63 = "a".repeat(63);

  it.each([
    ["ryan.rxd", "ryan.rxd"],
    ["Ryan.RXD", "ryan.rxd"],
    ["RYAN.RXD", "ryan.rxd"],
    [" ryan.rxd ", "ryan.rxd"],
    ["a.rxd", "a.rxd"],
    ["a-b.rxd", "a-b.rxd"],
    [`${l63}.rxd`, `${l63}.rxd`],
  ])("reads %j", (text, name) => {
    expect(parse(text)).toStrictEqual({ kind: "name", name });
  });

  it("reads a name in a link with an amount", () => {
    expect(parse("radiant:ryan.rxd?amount=2")).toStrictEqual({
      kind: "name",
      name: "ryan.rxd",
      amount: 200_000_000n,
    });
  });

  it.each(["ab.rxd", "-ab.rxd", "ab-.rxd", "a_b.rxd", `${"a".repeat(64)}.rxd`, ".rxd"])(
    "refuses %s",
    (text) => {
      expectInvalid(text);
    },
  );

  it("refuses names inside names", () => {
    expectInvalid("mail.alice.rxd", "names inside names");
  });

  it.each([
    ["a Kelvin sign for k", "\u212Aryan.rxd"],
    ["a Cyrillic look-alike", "r\u0443an.rxd"],
    ["a zero-width space", "ryan.rxd\u200b"],
    ["a NUL inside", "ry\u0000an.rxd"],
  ])("refuses a name with %s", (_, text) => {
    expectInvalid(text);
  });

  it("reads a name whatever its letter case", () => {
    expect(parseRecipient("Ryan.RXD", "mainnet")).toEqual({ kind: "name", name: "ryan.rxd" });
  });

  it("refuses a look-alike letter", () => {
    expect(parseRecipient("ryan\u212A.rxd", "mainnet")).toEqual({
      kind: "invalid", reason: "That is not a valid .rxd name. Use 3 to 63 letters, digits or hyphens.",
    });
  });

  it("has no names on testnet", () => {
    expect(parseRecipient("ryan.rxd", "testnet")).toEqual({ kind: "invalid", reason: "Names work on mainnet only." });
  });

  it("never reads a bare word as a name", () => {
    expect(parseRecipient("ryan", "mainnet").kind).toBe("invalid");
  });
});

describe("parseRecipient: everything else", () => {
  it.each([
    ["bitcoin:1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa", "Bitcoin"],
    ["bitcoincash:qpm2qsznhks23z7629mms6s4cwef74vcwvy22gdx6a", "Bitcoin Cash"],
    ["ethereum:0x52908400098527886E0F7030069857D2E4169EE7", "Ethereum"],
    ["0x52908400098527886E0F7030069857D2E4169EE7", "Ethereum"],
    ["bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq", "Bitcoin"],
    ["https://example.com/pay", "web link"],
  ])("names what %s is", (text, part) => {
    expectInvalid(text, part);
  });

  it.each([P2SH_ADDRESS, "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn"])(
    "passes the address check's own reason through for %s",
    (address) => {
      const check = checkAddress(address, "mainnet");
      expect(check.ok).toBe(false);
      if (!check.ok) expect(parse(address)).toEqual({ kind: "invalid", reason: check.error });
    },
  );

  it.each([
    ["a NUL inside an address", `${ADDRESS.slice(0, 5)}\u0000${ADDRESS.slice(5)}`],
    ["empty text", ""],
    ["spaces only", "   "],
    ["513 characters", "x".repeat(513)],
  ])("refuses %s", (_, text) => {
    expectInvalid(text);
  });

  it("refuses 100,000 characters quickly", () => {
    const text = "x".repeat(100_000);
    const t0 = performance.now();
    const r = parse(text);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(r.kind).toBe("invalid");
  });

  it("refuses an amount of zero and an amount with nine decimals", () => {
    for (const amount of ["0", "0.00000000", "1.123456789"]) {
      expect(parseRecipient(`radiant:${ADDRESS}?amount=${amount}`, "mainnet")).toEqual({
        kind: "invalid", reason: "That payment link has an amount this wallet can't read.",
      });
    }
  });

  it("refuses a mainnet address on testnet with the address check's own reason", () => {
    expect(parseRecipient(ADDRESS, "testnet")).toEqual({ kind: "invalid", reason: "That is a mainnet address, and this wallet is on testnet" });
  });
});
