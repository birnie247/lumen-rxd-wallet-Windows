import { expect, it } from "vitest";
import capability from "../../src-tauri/capabilities/default.json";
import rust from "../../src-tauri/src/lib.rs?raw";

const names = (capability.permissions as unknown[]).map((p) =>
  typeof p === "string" ? p : (p as { identifier: string }).identifier,
);

it("lets the page raise no notification of its own wording", () => {
  expect(names).not.toContain("notification:default");
  expect(names).not.toContain("notification:allow-notify");
  expect(names.filter((n) => n.startsWith("notification:")).every((n) => n === "notification:allow-is-permission-granted")).toBe(true);
});
it("fixes the notification's text in Rust and takes nothing from the page", () => {
  expect(rust).toContain('const ARRIVAL_TITLE: &str = "Lumen RXD Wallet";');
  expect(rust).toContain('const ARRIVAL_BODY: &str = "New activity in your wallet";');
  expect(rust).toMatch(/fn announce_arrival\(app: tauri::AppHandle\)/);
});
