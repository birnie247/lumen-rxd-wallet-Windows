import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveName, sameResolution, type NameResolution } from "./waveNames";

const A = "18qiat9Kff5niCcincht6efD8HhFfzL1AJ";
const B = "1HVCkGptuE3Xpy1AHF7UzjA1ULMnLwbMoB";
const P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
const TESTNET = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
const EXPLORER = "rxdexplorer.com";
const RADIANTCORE = "radiantcore.org";
const REG = (address: string, extra: Record<string, unknown> = {}) => ({
  name: "ryan",
  available: false,
  resolved: true,
  target: address,
  ...extra,
});
const UNREG = { name: "ryan", available: true, resolved: false };

type Reply = object | number | "hang" | "throw" | { text: string; status?: number };

/** A fetchImpl that answers from a table by host, and records what it was asked. */
function fakeFetch(table: Record<string, Reply>) {
  const asked: string[] = [];
  const aborted: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    asked.push(url);
    inits.push(init);
    const host = new URL(url).hostname;
    const reply = table[host];
    if (reply === "throw") return Promise.reject(new TypeError("network down"));
    if (reply === "hang") {
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted.push(host);
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    }
    if (typeof reply === "number") return Promise.resolve(new Response("{}", { status: reply }));
    if ("text" in reply) {
      return Promise.resolve(new Response(reply.text as string, { status: (reply.status as number) ?? 200 }));
    }
    return Promise.resolve(new Response(JSON.stringify(reply), { status: 200 }));
  }) as unknown as typeof fetch;
  return { fetchImpl, asked, aborted, inits };
}

const resolveWith = (explorer: Reply, radiantcore: Reply) =>
  resolveName("ryan.rxd", {
    fetchImpl: fakeFetch({ [EXPLORER]: explorer, [RADIANTCORE]: radiantcore }).fetchImpl,
  });

const singleOn = (answered: string, silent: string) => ({
  status: "single",
  address: A,
  answered: [answered],
  silent: [silent],
});

afterEach(() => {
  vi.useRealTimers();
});

describe("resolveName", () => {
  it("agrees when both give the same address", async () => {
    expect(await resolveWith(REG(A), REG(A))).toMatchObject({
      status: "agreed",
      address: A,
      inGrace: false,
      answered: [EXPLORER, RADIANTCORE],
    });
  });

  it("passes on the earlier expiry", async () => {
    const r = await resolveWith(REG(A, { expires: 1836648000 }), REG(A, { expires: 1836600000 }));
    expect(r).toMatchObject({ status: "agreed", expires: 1836600000 });
  });

  it("ignores an expiry that is not a number", async () => {
    const r = await resolveWith(REG(A, { expires: "soon" }), REG(A));
    expect(r.status).toBe("agreed");
    expect(r).toHaveProperty("expires", undefined);
  });

  it("is in grace when either source says so", async () => {
    expect(await resolveWith(REG(A, { status: "grace" }), REG(A))).toMatchObject({ status: "agreed", inGrace: true });
    expect(await resolveWith(REG(A), REG(A, { status: "grace" }))).toMatchObject({ status: "agreed", inGrace: true });
  });

  it("is a conflict when the addresses differ", async () => {
    expect(await resolveWith(REG(A), REG(B))).toEqual({
      status: "conflict",
      answers: [
        { host: EXPLORER, address: A },
        { host: RADIANTCORE, address: B },
      ],
    });
  });

  it("is a conflict when one has an address and the other says unregistered", async () => {
    expect(await resolveWith(REG(A), UNREG)).toEqual({
      status: "conflict",
      answers: [
        { host: EXPLORER, address: A },
        { host: RADIANTCORE, address: "unregistered" },
      ],
    });
  });

  it("is notfound when both say unregistered, or one does and the other is silent", async () => {
    expect(await resolveWith(UNREG, UNREG)).toEqual({ status: "notfound" });
    expect(await resolveWith(UNREG, "throw")).toEqual({ status: "notfound" });
  });

  it("is single on an HTTP error or a thrown error", async () => {
    expect(await resolveWith(REG(A), 500)).toMatchObject(singleOn(EXPLORER, RADIANTCORE));
    expect(await resolveWith(REG(A), 502)).toMatchObject(singleOn(EXPLORER, RADIANTCORE));
    expect(await resolveWith(404, REG(A))).toMatchObject(singleOn(RADIANTCORE, EXPLORER));
    expect(await resolveWith("throw", REG(A))).toMatchObject(singleOn(RADIANTCORE, EXPLORER));
  });

  const { target: _target, ...noTarget } = REG(A);
  it.each<[string, Reply]>([
    ["a body that is not JSON", { text: "<html>" }],
    ["a 3… address", REG(P2SH)],
    ["a testnet address", REG(TESTNET)],
    ["an address with a leading space", REG(" " + A)],
    ["an address with a trailing space", REG(A + " ")],
    ["an empty object", {}],
    ["an error object", { error: "x" }],
    ["resolved: false with an error", { resolved: false, error: "x" }],
    ["no target and an empty zone", { ...noTarget, zone: {} }],
  ])("counts %s as silence", async (_label, reply) => {
    expect(await resolveWith(reply, REG(A))).toMatchObject(singleOn(RADIANTCORE, EXPLORER));
  });

  it("is unavailable when both are silent", async () => {
    expect(await resolveWith(500, "throw")).toEqual({ status: "unavailable" });
    expect(await resolveWith(REG(P2SH), REG(P2SH))).toEqual({ status: "unavailable" });
    expect(await resolveWith({ resolved: false }, { resolved: false })).toEqual({ status: "unavailable" });
  });

  it("asks both sources before either answers, and gives up on them after timeoutMs", async () => {
    vi.useFakeTimers();
    const f = fakeFetch({ [EXPLORER]: "hang", [RADIANTCORE]: "hang" });
    const pending = resolveName("ryan.rxd", { fetchImpl: f.fetchImpl, timeoutMs: 100 });
    expect(f.asked).toEqual([
      "https://rxdexplorer.com/api/wave/resolve/ryan",
      "https://radiantcore.org/api/wave/resolve/ryan",
    ]);
    await vi.advanceTimersByTimeAsync(99);
    expect(f.aborted).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ status: "unavailable" });
    expect(f.aborted).toEqual([EXPLORER, RADIANTCORE]);
  });

  it("treats a source that never answers as silent", async () => {
    vi.useFakeTimers();
    const f = fakeFetch({ [EXPLORER]: REG(A), [RADIANTCORE]: "hang" });
    const pending = resolveName("ryan.rxd", { fetchImpl: f.fetchImpl, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    expect(await pending).toMatchObject(singleOn(EXPLORER, RADIANTCORE));
  });

  it("asks without the HTTP cache", async () => {
    const f = fakeFetch({ [EXPLORER]: REG(A), [RADIANTCORE]: REG(A) });
    await resolveName("ryan.rxd", { fetchImpl: f.fetchImpl });
    expect(f.inits.map((init) => init?.cache)).toEqual(["no-store", "no-store"]);
  });

  it("rejects and drops both requests when the caller aborts", async () => {
    const controller = new AbortController();
    const f = fakeFetch({ [EXPLORER]: "hang", [RADIANTCORE]: "hang" });
    const pending = resolveName("ryan.rxd", { fetchImpl: f.fetchImpl, signal: controller.signal });
    controller.abort("locked");
    await expect(pending).rejects.toBe("locked");
    expect(f.aborted).toEqual([EXPLORER, RADIANTCORE]);
  });

  it("rejects without asking when the signal is already aborted", async () => {
    const f = fakeFetch({ [EXPLORER]: REG(A), [RADIANTCORE]: REG(A) });
    const pending = resolveName("ryan.rxd", { fetchImpl: f.fetchImpl, signal: AbortSignal.abort("locked") });
    await expect(pending).rejects.toBe("locked");
    expect(f.asked).toEqual([]);
  });

  const X = "a51f1f1699d69da555f759";
  const Y = "619b03f897a4430d320f5f";
  const LONG = "ab".repeat(32);
  const held = (owner: string) => REG(A, { owner });

  it("passes the holder on when both report the same one", async () => {
    expect(await resolveWith(held(X), held(X))).toMatchObject({ status: "agreed", owner: X });
  });

  it.each<[string, Reply, Reply]>([
    ["two holders", held(X), held(Y)],
    ["one source without it", held(X), REG(A)],
    ["upper case", held(X.toUpperCase()), held(X.toUpperCase())],
    ["64 hex characters", held(LONG), held(LONG)],
  ])("passes no holder on for %s", async (_label, explorer, radiantcore) => {
    const r = await resolveWith(explorer, radiantcore);
    expect(r.status).toBe("agreed");
    expect(r).toHaveProperty("owner", undefined);
  });

  it("never carries the holder on a single answer", async () => {
    const r = await resolveWith(held(X), 502);
    expect(r.status).toBe("single");
    expect(r).not.toHaveProperty("owner");
  });
});

describe("sameResolution", () => {
  const agreed = (address: string, owner?: string): NameResolution => ({
    status: "agreed",
    address,
    owner,
    inGrace: false,
    answered: [EXPLORER, RADIANTCORE],
  });
  const single: NameResolution = {
    status: "single",
    address: A,
    inGrace: false,
    answered: [EXPLORER],
    silent: [RADIANTCORE],
  };

  it("needs the same status and the same address", () => {
    expect(sameResolution(agreed(A), agreed(A))).toBe(true);
    expect(sameResolution(agreed(A), single)).toBe(false);
    expect(sameResolution(agreed(A), agreed(B))).toBe(false);
    expect(sameResolution({ status: "notfound" }, { status: "notfound" })).toBe(true);
  });

  it("ignores the holder", () => {
    expect(sameResolution(agreed(A, "a51f1f1699d69da555f759"), agreed(A, "619b03f897a4430d320f5f"))).toBe(true);
  });
});
