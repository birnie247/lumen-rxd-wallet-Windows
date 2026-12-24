/**
 * Runs before every test file (vite.config.ts names it), so that no test can
 * reach the network: `fetch` rejects and a WebSocket cannot be made, until a
 * test puts its own stand-in in their place.
 */
function refused(what: string): Error {
  return new Error(`No test may reach the network: ${what} without a stand-in of the test's own.`);
}

globalThis.fetch = async (input) => {
  throw refused(`fetch was called for ${input instanceof Request ? input.url : input}`);
};

globalThis.WebSocket = class {
  constructor(url: string | URL) {
    throw refused(`a WebSocket to ${url} was opened`);
  }
} as unknown as typeof WebSocket;
