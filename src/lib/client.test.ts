import { describe, expect, it, vi } from "vitest";
import { LockableElectrumClient } from "./client";
import { NO_SERVER_MESSAGE } from "./servers";

describe("LockableElectrumClient", () => {
  it("reports a reconnect once per new socket, however many callers were waiting", async () => {
    const client = new LockableElectrumClient({ endpoint: "wss://x.example" });
    let sockets = 0;
    vi.spyOn(client as any, "openSocket").mockImplementation(async function (this: any) {
      sockets++;
      await new Promise((r) => setTimeout(r, 5));
      this.ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
    });
    const onReconnect = vi.fn();
    client.onReconnect = onReconnect;
    await client.connect(); // first socket: not a reconnect
    (client as any).ws = undefined; // the socket dropped
    await Promise.all([client.connect(), client.connect(), client.connect(), client.connect()]);
    expect(sockets).toBe(2);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    client.lock();
  });

  it("refuses to connect or ask anything when it has no server", async () => {
    const opened: string[] = [];
    class NeverOpened {
      constructor(url: string) {
        opened.push(url);
        throw new Error("opened a socket");
      }
    }
    const client = new LockableElectrumClient({ network: "testnet", webSocketCtor: NeverOpened as never });
    client.noServer = NO_SERVER_MESSAGE;
    await expect(client.connect()).rejects.toThrow(NO_SERVER_MESSAGE);
    await expect(client.request("server.features")).rejects.toThrow(NO_SERVER_MESSAGE);
    expect(opened).toEqual([]);
  });

  it("passes a new-block notification on, and nothing else", () => {
    const client = new LockableElectrumClient({ endpoint: "wss://x.example" });
    const onBlock = vi.fn();
    client.routeNewBlocks(onBlock);
    const notify = (method: string, params: unknown[]) =>
      (client as any).onMessage(JSON.stringify({ jsonrpc: "2.0", method, params }));
    notify("blockchain.scripthash.subscribe", ["ab".repeat(32), "s"]);
    expect(onBlock).not.toHaveBeenCalled();
    notify("blockchain.headers.subscribe", [{ height: 5, hex: "" }]);
    expect(onBlock).toHaveBeenCalledTimes(1);
  });
});
