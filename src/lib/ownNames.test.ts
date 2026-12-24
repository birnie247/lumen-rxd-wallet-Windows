import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressesToAsk,
  checkIsDue,
  findOwnNames,
  hasEnded,
  holderKey,
  nextChange,
  OWNED_BATCH,
  OWNED_MAX_ADDRESSES,
  OWNED_MAX_NAMES,
  OWNED_URL,
  ownNamesEnabled,
  SHOWN_FOR_MS,
  showMyNamesOn,
  shownNames,
  type OwnName,
} from "./ownNames";
import { DEFAULT_SETTINGS, type Settings } from "./settings";
import type { WalletAddress } from "./walletService";

const W1 = "1LAqH9fn6mSUCPCQ49Kx3SR4xq4ibLqxDH";
const W2 = "1LifTaoDxuxbPcc6MTvsaBELzyBft7RA9Y";
/** An address that is not this wallet's. */
const X = "18qiat9Kff5niCcincht6efD8HhFfzL1AJ";
const P2SH = "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy";
const EXPLORER = "rxdexplorer.com";
const RADIANTCORE = "radiantcore.org";
const wallet = new Set([W1, W2]);

const REG = (address: string, extra: Record<string, unknown> = {}) => ({
  name: "ryan",
  available: false,
  resolved: true,
  target: address,
  ...extra,
});
const UNREG = { name: "ryan", available: true, resolved: false };

type Reply = object | number | "hang" | "throw" | { text: string; status?: number };

/** A fetchImpl that answers from a table, by full URL or else by host, and records what it was asked. */
function fakeFetch(table: Record<string, Reply>) {
  const asked: string[] = [];
  const aborted: string[] = [];
  const inits: (RequestInit | undefined)[] = [];
  const fetchImpl = ((url: string, init?: RequestInit) => {
    asked.push(url);
    inits.push(init);
    const host = new URL(url).hostname;
    const reply = table[url] ?? table[host];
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

const lookupUrl = (host: string, label: string) => `https://${host}/api/wave/resolve/${label}`;
/** One finder entry, shaped as the explorer answers. */
const hit = (name: unknown, owner: string = W1, extra: Record<string, unknown> = {}) => ({
  name,
  owner,
  target: null,
  expires: null,
  status: "active",
  ...extra,
});
const found = (...names: unknown[]) => ({ names });
/** A registered name as a lookup source reports it, held by `holder`. */
const pays = (address: string, holder = W1, extra: Record<string, unknown> = {}) =>
  REG(address, { owner: holderKey(holder), ...extra });
/** The table entries for what each source says about one label. */
const says = (label: string, explorer: Reply, radiantcore: Reply = explorer) => ({
  [lookupUrl(EXPLORER, label)]: explorer,
  [lookupUrl(RADIANTCORE, label)]: radiantcore,
});
const isLookup = (url: string) => url.includes("/wave/resolve/");

async function run(table: Record<string, Reply>, asked: string[] = [W1, W2], timeoutMs?: number) {
  const f = fakeFetch(table);
  const result = await findOwnNames(asked, wallet, { fetchImpl: f.fetchImpl, timeoutMs });
  const lookups = f.asked.filter(isLookup);
  const posts = f.asked.flatMap((url, i) =>
    isLookup(url)
      ? []
      : [
          {
            url,
            method: f.inits[i]?.method,
            contentType: new Headers(f.inits[i]?.headers).get("content-type"),
            cache: f.inits[i]?.cache,
            redirect: f.inits[i]?.redirect,
            body: JSON.parse(String(f.inits[i]?.body)) as { addresses: string[] },
          },
        ],
  );
  return { result, lookups, posts, ...f };
}

const nothing = { status: "ok", names: [] };
const unavailable = { status: "unavailable" };
const only = (name: string, paysYou: boolean, address: string) => ({
  status: "ok",
  names: [expect.objectContaining({ name, paysYou, address })],
});
const addresses = (n: number) => Array.from({ length: n }, (_, i) => `addr-${String(i).padStart(3, "0")}`);
/** What became of a promise: "resolved", or what it rejected with. */
const settled = (p: Promise<unknown>) => p.then(() => "resolved", (e: unknown) => e);

beforeEach(() => {
  // Every call passes its own fetchImpl; one that did not must not reach a server.
  vi.stubGlobal("fetch", () => Promise.reject(new Error("a test made a real request")));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("holderKey", () => {
  it("is the first 11 bytes of the script's sha256", () => {
    expect(holderKey(W1)).toBe("a51f1f1699d69da555f759");
    expect(holderKey(W2)).toBe("619b03f897a4430d320f5f");
    expect(holderKey(X)).toBe("e6d19544ce3833fe2bcf0d");
  });

  it("throws on what is not an address, and on a P2SH address", () => {
    expect(() => holderKey("abc")).toThrow();
    expect(() => holderKey(P2SH)).toThrow();
  });
});

describe("findOwnNames", () => {
  it("lists a name that pays the wallet, with expiry and grace from the lookups", async () => {
    const { result } = await run({
      [OWNED_URL]: found(hit("ryan", W1, { target: X, expires: 1 })),
      ...says(
        "ryan",
        pays(W1, W1, { expires: 1836648000, status: "grace" }),
        pays(W1, W1, { expires: 1836600000 }),
      ),
    });
    expect(result).toEqual({
      status: "ok",
      names: [{ name: "ryan.rxd", paysYou: true, address: W1, expires: 1836600000, inGrace: true }],
    });
  });

  it("lists a name that is held but pays elsewhere", async () => {
    const { result } = await run({ [OWNED_URL]: found(hit("shop")), ...says("shop", pays(X)) });
    expect(result).toEqual({ status: "ok", names: [{ name: "shop.rxd", paysYou: false, address: X }] });
  });

  it("counts a name held by one wallet address and paying another as paying the wallet", async () => {
    const { result } = await run({ [OWNED_URL]: found(hit("ryan")), ...says("ryan", pays(W2)) });
    expect(result).toEqual(only("ryan.rxd", true, W2));
  });

  it.each([
    ["both say someone else holds it", pays(W1, X), pays(W1, X)],
    ["the two name different holders", pays(W1), pays(W1, X)],
    ["no holder is reported", REG(W1), REG(W1)],
    ["the two conflict", pays(W1), pays(W2)],
    ["it is not found", UNREG, UNREG],
  ])("leaves a claimed name out when %s", async (_, explorer, radiantcore) => {
    const { result, lookups } = await run({ [OWNED_URL]: found(hit("ryan")), ...says("ryan", explorer, radiantcore) });
    expect(result).toEqual(nothing);
    expect(lookups).toHaveLength(2);
  });

  it("is unavailable when one source is silent about a name", async () => {
    const { result } = await run({ [OWNED_URL]: found(hit("ryan")), ...says("ryan", pays(W1), 502) });
    expect(result).toEqual(unavailable);
  });

  it("is unavailable when both sources are silent about one name of two", async () => {
    const { result } = await run({
      [OWNED_URL]: found(hit("ryan"), hit("shop")),
      ...says("ryan", pays(W1)),
      ...says("shop", "throw"),
    });
    expect(result).toEqual(unavailable);
  });

  it.each<[string, Reply]>([
    ["502", 502],
    ["429", 429],
    ["a failed status with a well formed body", { text: JSON.stringify(found()), status: 429 }],
    ["a throw", "throw"],
    ["HTML", { text: "<html>" }],
    ["{}", {}],
    ["names that is no array", { names: "x" }],
    ["null", { text: "null" }],
  ])("is unavailable, and looks nothing up, when the find request answers %s", async (_, reply) => {
    const { result, lookups } = await run({ [OWNED_URL]: reply }, [W1]);
    expect(result).toEqual(unavailable);
    expect(lookups).toEqual([]);
  });

  it("is unavailable, and looks nothing up, when the find request times out", async () => {
    vi.useFakeTimers();
    const pending = run({ [OWNED_URL]: "hang" }, [W1], 30);
    await vi.advanceTimersByTimeAsync(30);
    const { result, lookups, aborted } = await pending;
    expect(result).toEqual(unavailable);
    expect(lookups).toEqual([]);
    expect(aborted).toHaveLength(1);
  });

  it("is unavailable when one find request of two fails", async () => {
    let calls = 0;
    const f = fakeFetch({ [OWNED_URL]: found() });
    const fetchImpl: typeof fetch = (input, init) =>
      ++calls === 2 ? Promise.resolve(new Response("{}", { status: 502 })) : f.fetchImpl(input, init);
    expect(await findOwnNames(addresses(OWNED_BATCH + 1), wallet, { fetchImpl })).toEqual(unavailable);
  });

  it("does not wait for a hanging find request once another failed, and aborts it", async () => {
    // Time stands still: only the failure can end the wait.
    vi.useFakeTimers();
    let calls = 0;
    const f = fakeFetch({ [OWNED_URL]: "hang" });
    const fetchImpl: typeof fetch = (input, init) =>
      ++calls === 2 ? Promise.resolve(new Response("{}", { status: 502 })) : f.fetchImpl(input, init);
    let result: unknown;
    void findOwnNames(addresses(OWNED_BATCH + 1), wallet, { fetchImpl }).then((r) => (result = r));
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toEqual(unavailable);
    expect(f.aborted).toHaveLength(1);
  });

  it("keeps a find entry in grace", async () => {
    const { result } = await run({
      [OWNED_URL]: found(hit("ryan", W1, { status: "grace" })),
      ...says("ryan", pays(W1)),
    });
    expect(result).toEqual(only("ryan.rxd", true, W1));
  });

  it("drops an entry whose holder was asked in another request, with no lookup", async () => {
    // W2 comes after a full batch, so it is asked in the second request only, and the
    // answer to the first one claims it. The sources would confirm the name.
    const asked = [...addresses(OWNED_BATCH), W2];
    const f = fakeFetch({ [EXPLORER]: pays(W1, W2), [RADIANTCORE]: pays(W1, W2) });
    const fetchImpl: typeof fetch = (input, init) => {
      if (String(input) !== OWNED_URL) return f.fetchImpl(input, init);
      const first = !String(init?.body).includes(W2);
      return Promise.resolve(new Response(JSON.stringify(first ? found(hit("ryan", W2)) : found())));
    };
    expect(await findOwnNames(asked, wallet, { fetchImpl })).toEqual(nothing);
    expect(f.asked).toEqual([]);
  });

  it.each<[string, unknown]>([
    ["an owner that was not asked", hit("ryan", X)],
    ["an expired status", hit("ryan", W1, { status: "expired" })],
    ["a superseded status", hit("ryan", W1, { status: "superseded" })],
    ["no status", hit("ryan", W1, { status: undefined })],
    ["name Ryan", hit("Ryan")],
    ["name ry_an", hit("ry_an")],
    ["a look-alike fullwidth r", hit("\uFF52yan")],
    ["name a.b", hit("a.b")],
    ["name ryan.rxd", hit("ryan.rxd")],
    ["a 64 character name", hit("a".repeat(64))],
    ["a number for a name", hit(5)],
    ["an entry that is null", null],
    ["an entry that is a string", "ryan"],
  ])("drops %s with no lookup", async (_, entry) => {
    // The sources would confirm anything, so only the drop keeps it out.
    const { result, lookups } = await run(
      { [OWNED_URL]: found(entry), [EXPLORER]: pays(W1), [RADIANTCORE]: pays(W1) },
      [W1],
    );
    expect(result).toEqual(nothing);
    expect(lookups).toEqual([]);
  });

  it.each([
    ["holder first", [W1, W2]],
    ["holder second", [W2, W1]],
  ])("gives one row for the same name twice (%s)", async (_, order) => {
    const { result, lookups } = await run({
      [OWNED_URL]: found(hit("ryan", order[0]), hit("ryan", order[1])),
      ...says("ryan", pays(W1)),
    });
    expect(result).toEqual(only("ryan.rxd", true, W1));
    expect(lookups).toHaveLength(2);
  });

  it("confirms at most 20 names of 1,000", async () => {
    const many = found(...Array.from({ length: 1000 }, (_, i) => hit(`name${i}`)));
    const { result, lookups } = await run({ [OWNED_URL]: many, [EXPLORER]: pays(W1), [RADIANTCORE]: pays(W1) }, [W1]);
    expect(OWNED_MAX_NAMES).toBe(20);
    expect(lookups).toHaveLength(40);
    expect(result.status === "ok" && result.names).toHaveLength(20);
  });

  it("past the cap, confirms the 20 first in name order", async () => {
    const labels = Array.from({ length: 30 }, (_, i) => `name${String(i).padStart(2, "0")}`);
    const { lookups } = await run({
      [OWNED_URL]: found(...[...labels].reverse().map((l) => hit(l))),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    const asked = [...new Set(lookups.map((url) => url.slice(url.lastIndexOf("/") + 1)))].sort();
    expect(asked).toEqual(labels.slice(0, 20));
  });

  it("sorts by name", async () => {
    const { result } = await run({
      [OWNED_URL]: found(hit("zed"), hit("abc"), hit("mid")),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    expect(result.status === "ok" && result.names.map((n) => n.name)).toEqual(["abc.rxd", "mid.rxd", "zed.rxd"]);
  });

  it("makes no request when there is nothing to ask", async () => {
    const { result, asked } = await run({}, []);
    expect(result).toEqual(nothing);
    expect(asked).toEqual([]);
  });

  it("has at most two names being looked up at once", async () => {
    vi.useFakeTimers();
    const labels = ["one", "two", "three", "four", "five"];
    const f = fakeFetch({
      [OWNED_URL]: found(...labels.map((l) => hit(l))),
      [EXPLORER]: pays(W1),
      [RADIANTCORE]: pays(W1),
    });
    const open = new Map<string, number>();
    let most = 0;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (!isLookup(url)) return f.fetchImpl(input, init);
      const label = url.slice(url.lastIndexOf("/") + 1);
      open.set(label, (open.get(label) ?? 0) + 1);
      most = Math.max(most, open.size);
      await new Promise((done) => setTimeout(done, 5));
      const left = open.get(label)! - 1;
      if (left) open.set(label, left);
      else open.delete(label);
      return f.fetchImpl(input, init);
    };
    const pending = findOwnNames([W1], wallet, { fetchImpl });
    await vi.advanceTimersByTimeAsync(100);
    const result = await pending;
    expect(most).toBe(2);
    expect(result.status === "ok" && result.names).toHaveLength(5);
  });
});

describe("what leaves the computer", () => {
  it.each([
    [60, 3],
    [130, 4],
  ])("asks about %i addresses in %i requests of at most 25, never more than 100 in all", async (n, requests) => {
    const given = addresses(n);
    const { posts } = await run({ [OWNED_URL]: found() }, given);
    expect([OWNED_BATCH, OWNED_MAX_ADDRESSES]).toEqual([25, 100]);
    expect(posts).toHaveLength(requests);
    expect(posts.every((p) => p.body.addresses.length <= 25)).toBe(true);
    expect(posts.flatMap((p) => p.body.addresses)).toEqual(given.slice(0, 100));
  });

  it("sends the addresses only in the body of a plain POST to the explorer", async () => {
    const many = [W1, W2, ...addresses(28)];
    const { posts, asked, inits } = await run({ [OWNED_URL]: found(hit("ryan")), ...says("ryan", pays(W2)) }, many);

    expect(OWNED_URL).toBe("https://rxdexplorer.com/api/wave/owned");
    expect(posts).toHaveLength(2);
    for (const p of posts) {
      expect(p).toMatchObject({ url: OWNED_URL, method: "POST", cache: "no-store", redirect: "error" });
      expect(p.contentType).toBeNull();
      expect(Object.keys(p.body)).toEqual(["addresses"]);
    }
    expect(asked.filter((url) => many.some((a) => url.includes(a)))).toEqual([]);
    const toRadiantcore = asked.flatMap((url, i) =>
      new URL(url).hostname === RADIANTCORE
        ? [url + JSON.stringify([inits[i], [...new Headers(inits[i]?.headers)]])]
        : [],
    );
    expect(toRadiantcore).toHaveLength(1);
    expect(toRadiantcore.filter((sent) => many.some((a) => sent.includes(a)))).toEqual([]);
  });
});

describe("the caller's abort", () => {
  beforeEach(() => {
    // Time stands still, so no request is ever ended by its own time limit.
    vi.useFakeTimers();
  });

  it("during the find requests rejects and aborts every one", async () => {
    const controller = new AbortController();
    const f = fakeFetch({ [OWNED_URL]: "hang" });
    const pending = settled(
      findOwnNames(addresses(OWNED_BATCH + 1), wallet, { fetchImpl: f.fetchImpl, signal: controller.signal }),
    );
    await vi.advanceTimersByTimeAsync(0);
    controller.abort("locked");
    expect(await pending).toBe("locked");
    expect(f.aborted).toHaveLength(2);
  });

  it("during the lookups rejects, aborts them and starts no more", async () => {
    const controller = new AbortController();
    // The finder shares the explorer's host: its own URL entry wins.
    const f = fakeFetch({
      [OWNED_URL]: found(hit("one"), hit("two"), hit("three")),
      [EXPLORER]: "hang",
      [RADIANTCORE]: "hang",
    });
    const pending = settled(findOwnNames([W1], wallet, { fetchImpl: f.fetchImpl, signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(0);
    controller.abort("locked");
    expect(await pending).toBe("locked");
    expect(f.aborted).toHaveLength(4);
    expect(f.asked).toHaveLength(5);
  });

  it("already given makes no request", async () => {
    const f = fakeFetch({ [OWNED_URL]: found() });
    const result = await settled(
      findOwnNames([W1], wallet, { fetchImpl: f.fetchImpl, signal: AbortSignal.abort("locked") }),
    );
    expect(result).toBe("locked");
    expect(f.asked).toEqual([]);
  });
});

describe("checkIsDue", () => {
  const MIN = 60_000;
  const at = 1_000_000_000;
  const good = { asked: "a,b", at, ok: true };
  const failed = { ...good, ok: false };

  it("is due when there was no check, or other addresses are asked", () => {
    expect(checkIsDue(undefined, "a,b", at)).toBe(true);
    expect(checkIsDue(good, "a,b,c", at + 1)).toBe(true);
    expect(checkIsDue(good, "a,b", at)).toBe(false);
    expect(checkIsDue(failed, "a,b", at)).toBe(false);
  });

  it("is due 10 minutes after a good check and not before", () => {
    expect(checkIsDue(good, "a,b", at + 10 * MIN)).toBe(true);
    expect(checkIsDue(good, "a,b", at + 10 * MIN - 1)).toBe(false);
  });

  it("is due 1 minute after a failed check and not before", () => {
    expect(checkIsDue(failed, "a,b", at + MIN)).toBe(true);
    expect(checkIsDue(failed, "a,b", at + MIN - 1)).toBe(false);
  });

  it("is due at once when the clock was set back", () => {
    expect(checkIsDue(good, "a,b", at - 1)).toBe(true);
    expect(checkIsDue(failed, "a,b", at - 1)).toBe(true);
  });
});

const AT = 1_800_000_000_000;
const LATER = AT + 30 * 60_000;
const seconds = (ms: number) => ms / 1000;
const paying = (expires?: number, inGrace = false): OwnName => ({
  name: "ryan.rxd",
  paysYou: true,
  address: W1,
  expires,
  inGrace,
});
const elsewhere: OwnName = { name: "shop.rxd", paysYou: false, address: X };
const shownAt = (names: OwnName[], now: number) => shownNames({ names, at: AT }, now);
const fresh = [paying(seconds(AT) + 86_400), elsewhere];

describe("shownNames", () => {
  it("shows names for 60 minutes after they were confirmed, not later", () => {
    expect(SHOWN_FOR_MS).toBe(3_600_000);
    expect(shownAt(fresh, AT)).toEqual(fresh);
    expect(shownAt(fresh, AT + SHOWN_FOR_MS)).toEqual(fresh);
    expect(shownAt(fresh, AT + SHOWN_FOR_MS + 1)).toEqual([]);
  });

  it("counts a clock set back as fresh", () => {
    expect(shownAt(fresh, AT - 1)).toEqual(fresh);
    expect(shownAt(fresh, AT - 10 * SHOWN_FOR_MS)).toEqual(fresh);
  });

  it("puts a name that expired since it was confirmed in grace, from the moment it expires", () => {
    expect(shownAt([paying(seconds(AT) + 1), elsewhere], LATER)).toEqual([paying(seconds(AT) + 1, true), elsewhere]);
    expect(shownAt([paying(seconds(LATER))], LATER)).toEqual([paying(seconds(LATER), true)]);
    expect(shownAt([paying(seconds(LATER))], LATER - 1)).toEqual([paying(seconds(LATER))]);
  });

  it("leaves the rest as it was confirmed", () => {
    for (const name of [
      paying(seconds(AT)),
      paying(seconds(AT) - 5),
      paying(),
      paying(seconds(AT) + 1, true),
      paying(seconds(AT) - 5, true),
    ]) {
      expect(shownAt([name], LATER)).toEqual([name]);
    }
  });
});

describe("nextChange", () => {
  const end = AT + SHOWN_FOR_MS + 1;
  const next = (names: OwnName[], now: number) => nextChange({ names, at: AT }, now);
  const expiring = [paying(seconds(LATER)), paying(seconds(LATER) + 60), elsewhere];

  it("is the next expiry inside the 60 minutes, then the 60 minute mark, then null", () => {
    expect(next(expiring, AT)).toBe(LATER);
    expect(next(expiring, LATER)).toBe(LATER + 60_000);
    expect(next(expiring, LATER + 60_000)).toBe(end);
    expect(next(expiring, end)).toBeNull();
    expect(next(expiring, end + 1)).toBeNull();
  });

  it("is the 60 minute mark for an expiry that is years away, already past or unknown", () => {
    const names = [paying(seconds(AT) + 10 * 365 * 86_400), paying(seconds(AT)), paying(), elsewhere];
    expect(next(names, AT)).toBe(end);
  });

  it("is where what is shown changes, not before", () => {
    expect(shownAt(fresh, end - 1)).toEqual(fresh);
    expect(shownAt(fresh, end)).toEqual([]);
    expect(next(fresh, end - 1)).toBe(end);
  });

  it("is at most an hour ahead when the clock was set back", () => {
    for (const back of [1, 90 * 60_000, 400 * 86_400_000]) {
      const wait = next(expiring, AT - back)! - (AT - back);
      expect(wait).toBeGreaterThan(0);
      expect(wait).toBeLessThanOrEqual(SHOWN_FOR_MS + 1);
    }
  });
});

describe("hasEnded", () => {
  it("is true only for a paying name past its expiry and not in grace", () => {
    vi.useFakeTimers({ now: AT });
    expect(hasEnded(paying(seconds(AT)))).toBe(true);
    expect(hasEnded(paying(seconds(AT) + 1))).toBe(false);
    expect(hasEnded(paying(seconds(AT) - 5, true))).toBe(false);
    expect(hasEnded(paying())).toBe(false);
    expect(hasEnded(elsewhere)).toBe(false);
  });
});

/** An entry of the scan's address list. */
const entry = (address: string, index: number, used: boolean, change = 0): WalletAddress => ({
  address,
  change,
  index,
  used,
});

describe("addressesToAsk", () => {
  it("asks the current receive address first, then used receive, then used change addresses", () => {
    // Change entries listed first, so the order comes from the chain, not the array.
    const list = [
      entry("c0", 0, true, 1),
      entry("c1", 1, false, 1),
      entry("r0", 0, true),
      entry("r1", 1, false),
      entry("r2", 2, true),
      entry("r3", 3, false),
    ];
    expect(addressesToAsk(list, "r1")).toEqual(["r1", "r0", "r2", "c0"]);
    // And none twice, when the current receive address is a used one.
    expect(addressesToAsk(list, "r2")).toEqual(["r2", "r0", "c0"]);
  });

  it("never asks an unused address other than the current receive address", async () => {
    const list = [entry("r0", 0, false), entry("r1", 1, false), entry("c0", 0, false, 1)];
    expect(addressesToAsk(list, "r0")).toEqual(["r0"]);
    const { posts, result } = await run({ [OWNED_URL]: found() }, addressesToAsk(list, "r0"));
    expect(posts).toHaveLength(1);
    expect(result).toEqual(nothing);
  });

  it("gives at most 100", () => {
    const list = addressesToAsk(
      Array.from({ length: 150 }, (_, i) => entry(`r${i}`, i, true)),
      "next",
    );
    expect(list).toHaveLength(100);
    expect([list[0], list[99]]).toEqual(["next", "r98"]);
  });
});

describe("showMyNamesOn", () => {
  const OTHER = "wss://electrumx.radiant4people.com:50022";
  const on = (patch: Partial<Settings>) => showMyNamesOn({ ...DEFAULT_SETTINGS, showMyNames: null, ...patch });

  it("goes by the server until the user chooses, then by the choice", () => {
    expect(on({})).toBe(true);
    expect(on({ customEndpoint: OTHER })).toBe(false);
    expect(on({ showMyNames: false })).toBe(false);
    expect(on({ customEndpoint: OTHER, showMyNames: true })).toBe(true);
  });

  it("does not depend on name lookups", () => {
    expect(on({ nameLookups: false })).toBe(true);
  });
});

describe("ownNamesEnabled", () => {
  const OTHER = "wss://electrumx.radiant4people.com:50022";
  const on = (patch: Partial<Settings>) => ownNamesEnabled({ ...DEFAULT_SETTINGS, showMyNames: null, ...patch });

  it("is on for a wallet on the default server until the user chooses", () => {
    expect(on({})).toBe(true);
  });

  it("is off on another operator's server until the user chooses", () => {
    expect(on({ customEndpoint: OTHER })).toBe(false);
  });

  it("is off on a server the list does not know until the user chooses", () => {
    expect(on({ customEndpoint: "wss://my.node:50022" })).toBe(false);
  });

  it("is on for the default operator's server typed by hand", () => {
    expect(on({ customEndpoint: "wss://rxdexplorer.com:443/" })).toBe(true);
    expect(on({ customEndpoint: "WSS://RXDEXPLORER.COM:443/" })).toBe(true);
  });

  it("is off on another host under the default operator's name", () => {
    expect(on({ customEndpoint: "wss://www.rxdexplorer.com" })).toBe(false);
  });

  it("follows the user's choice on every server", () => {
    expect(on({ customEndpoint: OTHER, showMyNames: true })).toBe(true);
    expect(on({ showMyNames: false })).toBe(false);
  });

  it("is off while name lookups are off, and on testnet", () => {
    expect(on({ showMyNames: true, nameLookups: false })).toBe(false);
    expect(on({ showMyNames: true, network: "testnet" })).toBe(false);
  });
});
