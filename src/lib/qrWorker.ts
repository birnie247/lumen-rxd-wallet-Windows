/** Decodes one picture's pixels away from the window's own thread. See browserTools.decode. */
import { decodePixels, type Pixels } from "./qrPicture";

self.onmessage = (e: MessageEvent<Pixels>) => self.postMessage({ text: decodePixels(e.data) });
