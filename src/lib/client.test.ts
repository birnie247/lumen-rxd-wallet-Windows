import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LockableElectrumClient } from "./client";
import { NO_SERVER_MESSAGE } from "./servers";

/** Every stand-in socket a test opened, in order. */
let sockets: FakeSocket[];

class FakeSocket {
  readyState = 0;
  close = vi.fn();
  private listeners: Record<string, (() => void)[]> = {};

  constructor(readonly url: string) {
    sockets.push(this);
  }
  addEventListener(type: string, listener: () => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  send() {}
  open() {
    this.readyState = 1;
    this.emit("open");
  }
  emit(type: string) {
    for (const listener of this.listeners[type] ?? []) listener();
  }
}

/** Let the SDK get as far as it can: it makes a socket a moment after connect(). */
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  sockets = [];
  // If an injected socket were ever ignored, the test must fail, not go online.
  vi.stubGlobal(
    "WebSocket",
    class {
      constructor() {
        throw new Error("used the real WebSocket");
      }
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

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

  it("reports a reconnect when a connection that failed at first comes up", async () => {
    const client = new LockableElectrumClient({
      endpoint: "wss://x.example",
      reconnect: false,
      webSocketCtor: FakeSocket as never,
    });
    const onReconnect = vi.fn();
    client.onReconnect = onReconnect;
    const offline = expect(client.connect()).rejects.toThrow("WebSocket error");
    await settle();
    sockets[0].readyState = 3;
    sockets[0].emit("error");
    sockets[0].emit("close");
    await offline;
    expect(onReconnect).not.toHaveBeenCalled();

    // Whatever was asked for while it was down was never sent: the caller must ask again.
    const online = Promise.all([client.connect(), client.connect()]);
    await settle();
    sockets[1].open();
    await online;
    expect(sockets).toHaveLength(2);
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

  it("closes every socket it ever opened when it locks, also one the SDK no longer holds", async () => {
    const client = new LockableElectrumClient({
      endpoint: "wss://x.example",
      reconnect: false,
      webSocketCtor: FakeSocket as never,
    });
    const first = client.connect();
    await settle();
    sockets[0].open();
    await first;

    sockets[0].readyState = 2; // the server is closing it; its close event is still to come
    const second = client.connect();
    await settle();
    sockets[0].readyState = 3;
    sockets[0].emit("close"); // the SDK now lets go of the second socket
    sockets[1].open();
    await second;
    client.request("server.features").catch(() => {});
    await settle();
    expect(sockets).toHaveLength(3);

    client.lock();
    expect(sockets[1].close).toHaveBeenCalled();
    expect(sockets[2].close).toHaveBeenCalled();
    expect(sockets[0].close).not.toHaveBeenCalled(); // closed long ago, and forgotten
  });

  it("closes the socket of a connection that had only just begun when it locks", async () => {
    const client = new LockableElectrumClient({
      endpoint: "wss://x.example",
      webSocketCtor: FakeSocket as never,
    });
    client.connect().catch(() => {});
    client.lock(); // in the same turn: there is no socket yet
    expect(sockets).toHaveLength(0);
    await settle();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].close).toHaveBeenCalled();
  });

  it("uses the WebSocket there is when it connects, not when it was made", async () => {
    const client = new LockableElectrumClient({ endpoint: "wss://x.example" });
    vi.stubGlobal("WebSocket", FakeSocket);
    const connecting = client.connect();
    await settle();
    sockets[0].open();
    await connecting;
    expect(sockets.map((s) => s.url)).toEqual(["wss://x.example"]);
    client.lock();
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
