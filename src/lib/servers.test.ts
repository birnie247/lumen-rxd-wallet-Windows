import { describe, expect, it } from "vitest";
import {
  SERVERS, NO_SERVER_MESSAGE, canonicalServerUrl, crossCheckCandidates, defaultEndpoint, findServer,
  isDefaultOperator, operatorOf, resolveEndpoint,
} from "./servers";

describe("servers", () => {
  it("makes rxdexplorer.com the mainnet default and gives testnet none", () => {
    expect(defaultEndpoint("mainnet")).toBe("wss://rxdexplorer.com");
    expect(defaultEndpoint("testnet")).toBe("");
    expect(defaultEndpoint("regtest")).toBe("");
    expect(SERVERS.mainnet[0]).toEqual({ url: "wss://rxdexplorer.com", operator: "rxdexplorer.com", verified: true });
  });
  it("lets a typed server win, and falls back to the default", () => {
    expect(resolveEndpoint({ network: "mainnet", customEndpoint: "wss://my.node:50022" })).toBe("wss://my.node:50022");
    expect(resolveEndpoint({ network: "mainnet", customEndpoint: "" })).toBe("wss://rxdexplorer.com");
    expect(resolveEndpoint({ network: "testnet", customEndpoint: "" })).toBe("");
  });
  it("treats spellings of one server as the same", () => {
    for (const spelled of ["wss://rxdexplorer.com", "WSS://RxdExplorer.com/", "wss://rxdexplorer.com:443", " wss://rxdexplorer.com "]) {
      expect(canonicalServerUrl(spelled)).toBe("wss://rxdexplorer.com");
      expect(operatorOf("mainnet", spelled)).toBe("rxdexplorer.com");
      expect(isDefaultOperator("mainnet", spelled)).toBe(true);
    }
    expect(canonicalServerUrl("wss://electrumx.radiantcore.org:443")).toBe("wss://electrumx.radiantcore.org");
  });
  it("names the operator of each known server, and none for a stranger", () => {
    expect(operatorOf("mainnet", "wss://electrumx2.radiant4people.com:50022")).toBe("radiant4people.com");
    expect(operatorOf("mainnet", "wss://electrumx.radiant4people.com:50022")).toBe("radiant4people.com");
    expect(operatorOf("mainnet", "wss://electrumx.radiantcore.org:443")).toBe("radiantcore.org");
    expect(operatorOf("mainnet", "wss://my.node:50022")).toBeNull();
    expect(isDefaultOperator("mainnet", "wss://electrumx.radiantcore.org:443")).toBe(false);
    expect(isDefaultOperator("mainnet", "wss://my.node:50022")).toBe(false);
    expect(isDefaultOperator("testnet", "wss://rxdexplorer.com")).toBe(false);
    expect(findServer("mainnet", "not a url")).toBeUndefined();
  });
  it("has the sentence for a network with no server", () => {
    expect(NO_SERVER_MESSAGE).toBe("Testnet needs a testnet server: enter one in Settings.");
  });
});

describe("who is asked for a second opinion", () => {
  const R4P = "wss://electrumx2.radiant4people.com:50022";
  const CORE = "wss://electrumx.radiantcore.org:443";
  const urls = (endpoint: string) => crossCheckCandidates("mainnet", endpoint).map((s) => s.url);

  it("asks radiant4people first and radiantcore second for a wallet on the default server", () => {
    expect(urls("wss://rxdexplorer.com")).toEqual([R4P, CORE]);
  });
  it("asks radiant4people alone for a wallet on radiantcore", () => {
    expect(urls(CORE)).toEqual([R4P]);
  });
  it("asks radiantcore alone for a wallet on either radiant4people server", () => {
    expect(urls("wss://electrumx.radiant4people.com:50022")).toEqual([CORE]);
    expect(urls(R4P)).toEqual([CORE]);
  });
  it("asks radiant4people, then radiantcore, for a wallet on a server it does not know", () => {
    expect(urls("wss://my.node:50022")).toEqual([R4P, CORE]);
    // Ends in a listed name, but not after a dot: another domain.
    expect(urls("wss://notradiant4people.com:50022")).toEqual([R4P, CORE]);
  });
  it("never asks the wallet's own operator, also for another host of that operator", () => {
    expect(urls("wss://electrumx9.radiant4people.com:50022")).toEqual([CORE]);
    expect(urls("wss://www.rxdexplorer.com")).toEqual([R4P, CORE]);
  });
  it.each([
    ["wss://electrumx2.radiant4people.com.:50022", [CORE]],
    ["wss://electrumx.radiantcore.org.", [R4P]],
    ["wss://rxdexplorer.com.", [R4P, CORE]],
  ])("never asks the wallet's own operator for %s, written with a trailing dot", (endpoint, asked) => {
    expect(urls(endpoint)).toEqual(asked);
  });
  it.each([
    ["wss://electrumx2.radiant4people.com..:50022", [CORE]],
    ["wss://electrumx.radiantcore.org..", [R4P]],
  ])("never asks the wallet's own operator for %s, written with two trailing dots", (endpoint, asked) => {
    expect(urls(endpoint)).toEqual(asked);
  });
  it("gives one server when one is asked for, and none on a network without servers", () => {
    expect(crossCheckCandidates("mainnet", "wss://rxdexplorer.com", 1).map((s) => s.url)).toEqual([R4P]);
    expect(crossCheckCandidates("testnet", "wss://my.node:50022")).toEqual([]);
  });
});
