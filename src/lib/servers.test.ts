import { describe, expect, it } from "vitest";
import {
  SERVERS, NO_SERVER_MESSAGE, canonicalServerUrl, defaultEndpoint, findServer,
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
