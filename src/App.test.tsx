// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("./state/AppContext", () => ({
  useApp: () => ({
    phase: "error",
    error: "The wallet file C:\\x\\wallet.json is damaged, so the app left it untouched.",
  }),
}));

import { App } from "./App";

afterEach(cleanup);

describe("App", () => {
  it("shows why the wallet file can't be used, with no way to create a wallet over it", () => {
    render(<App />);
    expect(screen.getByText(/is damaged, so the app left it untouched/)).toBeTruthy();
    expect(screen.getByText("Try again")).toBeTruthy();
    expect(screen.queryByText("Create a new wallet")).toBeNull();
  });
});
