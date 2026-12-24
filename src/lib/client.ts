/**
 * The SDK's ElectrumClient, made safe to lock and to watch many scripthashes.
 *
 * - After lock() it never connects again. The SDK's request() calls connect(),
 *   which clears its "closed by user" flag and reopens the socket, so a scan
 *   still running when the wallet locked reconnected and carried on.
 * - lock() closes every socket the client opened. The SDK holds only one, and
 *   loses it when the close event of an older socket arrives late.
 * - Scripthash notifications go to one handler that knows every watched hash.
 *   The SDK keeps one handler per method name, so each subscribe() replaced
 *   the last one and only the last-subscribed address triggered a refresh.
 * - A reconnect is reported. A new socket starts with no subscriptions, so the
 *   caller must subscribe again. The first socket counts as one when an attempt
 *   failed before it: what the caller asked for in the meantime was never sent.
 * - With no server for its network it refuses to connect, instead of using the
 *   SDK's default, which is on mainnet.
 */
import { ElectrumClient, type ElectrumClientOptions } from "@radiant-core/sdk";

export class WalletLockedError extends Error {
  constructor() {
    super("Wallet locked");
    this.name = "WalletLockedError";
  }
}

type NotificationHandlers = Map<string, (params: unknown[]) => void>;

type SocketCtor = NonNullable<ElectrumClientOptions["webSocketCtor"]>;
type Socket = InstanceType<SocketCtor>;

export class LockableElectrumClient extends ElectrumClient {
  private locked = false;
  /** The socket last seen open, to tell a reconnect from the first connect. */
  private lastSocket: unknown = undefined;
  /** An attempt to connect has failed. */
  private failed = false;
  /** Called once each time the client opens a socket after its first, or after an attempt that failed. */
  onReconnect: (() => void) | null = null;
  /** Set when there is no server to use: why, thrown instead of connecting. */
  noServer: string | null = null;
  /** Every socket this client opened that has not closed yet. */
  private readonly sockets: Set<Socket>;

  constructor(options: ElectrumClientOptions = {}) {
    const sockets = new Set<Socket>();
    // What the SDK makes its sockets with: the real constructor, looked up each
    // time, with each socket noted until it closes.
    const noted = function (url: string): Socket {
      const Ctor = options.webSocketCtor ?? (globalThis.WebSocket as unknown as SocketCtor);
      const socket = new Ctor(url);
      sockets.add(socket);
      socket.addEventListener("close", () => sockets.delete(socket));
      return socket;
    };
    super({ ...options, webSocketCtor: noted as unknown as SocketCtor });
    this.sockets = sockets;
  }

  override async connect(): Promise<void> {
    if (this.locked) throw new WalletLockedError();
    if (this.noServer) throw new Error(this.noServer);
    try {
      await super.connect();
    } catch (e) {
      this.failed = true;
      throw e;
    }
    if (this.locked) {
      this.close();
      throw new WalletLockedError();
    }
    // Several callers can be waiting on the same new socket: report it once.
    const ws = (this as unknown as { ws?: unknown }).ws;
    if (ws && ws !== this.lastSocket) {
      const reconnect = this.lastSocket !== undefined || this.failed;
      this.lastSocket = ws;
      if (reconnect) this.onReconnect?.();
    }
  }

  override async request<T = unknown>(method: string, ...params: unknown[]): Promise<T> {
    if (this.locked) throw new WalletLockedError();
    if (this.noServer) throw new Error(this.noServer);
    return super.request<T>(method, ...params);
  }

  /** Send every notification for a hash in `watched` to `onUpdate`. */
  routeScripthashUpdates(watched: Set<string>, onUpdate: (hash: string) => void): void {
    // The SDK keeps notification handlers in a private map keyed by method.
    const handlers = (this as unknown as { subscriptions: NotificationHandlers }).subscriptions;
    handlers.set("blockchain.scripthash.subscribe", (params) => {
      const hash = String(params[0]);
      if (watched.has(hash)) onUpdate(hash);
    });
  }

  /** Send every new-block notification from the server to `onBlock`. */
  routeNewBlocks(onBlock: () => void): void {
    const handlers = (this as unknown as { subscriptions: NotificationHandlers }).subscriptions;
    handlers.set("blockchain.headers.subscribe", () => onBlock());
  }

  /** Close for good: nothing can reconnect this client afterwards. */
  lock(): void {
    this.locked = true;
    this.onReconnect = null;
    this.closeAll();
    // A connect() that had only just begun makes its socket a moment from now.
    setTimeout(() => this.closeAll(), 0);
  }

  private closeAll(): void {
    this.close();
    for (const socket of this.sockets) socket.close();
  }

  get isLocked(): boolean {
    return this.locked;
  }
}
