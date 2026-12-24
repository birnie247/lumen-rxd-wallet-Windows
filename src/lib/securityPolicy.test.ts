import { expect, it } from "vitest";
import config from "../../src-tauri/tauri.conf.json";
import { NAME_SOURCES } from "./waveNames";

it("lets the page reach the two name servers over https, and no other web host", () => {
  const connect = config.app.security.csp.split(";").map((part) => part.trim()).find((part) => part.startsWith("connect-src "))!;
  const https = connect.split(/\s+/).filter((source) => source.startsWith("https:"));
  expect(https.sort()).toEqual(NAME_SOURCES.map((source) => new URL(source).origin).sort());
});
