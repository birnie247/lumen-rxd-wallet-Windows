/**
 * The ElectrumX servers this wallet knows, who runs them, and which one a
 * wallet uses. The app always passes the server from here to its clients, so
 * the SDK's built-in default is never used.
 */
import type { NetworkName } from "@radiant-core/sdk";

export interface ServerEntry {
  url: string;
  /** Who runs it. Two servers of one operator count as one opinion. */
  operator: string;
  /** False when the server's certificate does not name this host. */
  verified: boolean;
}

/** The known servers of each network; the first one is the network's default. */
export const SERVERS: Record<NetworkName, ServerEntry[]> = {
  mainnet: [
    { url: "wss://rxdexplorer.com", operator: "rxdexplorer.com", verified: true },
    // Its certificate names electrumx2.radiant4people.com only.
    { url: "wss://electrumx.radiant4people.com:50022", operator: "radiant4people.com", verified: false },
    { url: "wss://electrumx2.radiant4people.com:50022", operator: "radiant4people.com", verified: true },
    { url: "wss://electrumx.radiantcore.org:443", operator: "radiantcore.org", verified: true },
  ],
  testnet: [],
  regtest: [],
};

/** What a wallet says instead of connecting when its network has no server. */
export const NO_SERVER_MESSAGE = "Testnet needs a testnet server: enter one in Settings.";

/**
 * One spelling per server, for comparing: `wss://host[:port]`, lowercased, no
 * trailing slash, `:443` dropped. A string that is not a wss:// address is
 * only trimmed and lowercased.
 */
export function canonicalServerUrl(url: string): string {
  const text = url.trim().toLowerCase();
  try {
    const parsed = new URL(text);
    // The parser has already dropped :443, the default port of wss.
    if (parsed.protocol === "wss:") return `wss://${parsed.host}`;
  } catch {
    // Not an address: compared as the text it is.
  }
  return text;
}

/** The known server at `endpoint`, however its address is spelled. */
export function findServer(network: NetworkName, endpoint: string): ServerEntry | undefined {
  const wanted = canonicalServerUrl(endpoint);
  return SERVERS[network].find((s) => canonicalServerUrl(s.url) === wanted);
}

/** The server used when none is typed in Settings; "" when the network has none. */
export function defaultEndpoint(network: NetworkName): string {
  return SERVERS[network][0]?.url ?? "";
}

/** The operator of a known server, or null for a server this list does not know. */
export function operatorOf(network: NetworkName, endpoint: string): string | null {
  return findServer(network, endpoint)?.operator ?? null;
}

/** True when `endpoint` is run by the operator of the network's default server. */
export function isDefaultOperator(network: NetworkName, endpoint: string): boolean {
  const operator = operatorOf(network, endpoint);
  return operator !== null && operator === operatorOf(network, defaultEndpoint(network));
}

/** The endpoint a wallet with these settings connects to; "" when there is none. */
export function resolveEndpoint(settings: { network: NetworkName; customEndpoint: string }): string {
  return settings.customEndpoint || defaultEndpoint(settings.network);
}
