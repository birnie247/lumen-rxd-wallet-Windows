// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { P2SH_ADDRESS, makeWallet, OTHER_ADDRESS } from "../test/fixtures";
import type { NameResolution, resolveName } from "../lib/waveNames";
import { RecipientField, useRecipient, type RecipientControl } from "./RecipientField";

const ADDRESS = OTHER_ADDRESS;
const SECOND_ADDRESS = makeWallet().currentAddress.address;
const HOSTS = ["rxdexplorer.com", "radiantcore.org"];

const agreed = (address = ADDRESS, extra: { expires?: number; inGrace?: boolean } = {}): NameResolution => ({
  status: "agreed",
  address,
  inGrace: false,
  answered: HOSTS,
  ...extra,
});
const single = (address = ADDRESS): NameResolution => ({
  status: "single",
  address,
  inGrace: false,
  answered: [HOSTS[0]],
  silent: [HOSTS[1]],
});

let resolve: Mock<typeof resolveName>;
let onLinkAmount: Mock<(photons: bigint) => void>;
/** What the hook returned on the latest render. */
let control: RecipientControl;

interface HarnessProps {
  network?: "mainnet" | "testnet";
  lookupsEnabled?: boolean;
  disabled?: boolean;
}

function Harness({ network = "mainnet", lookupsEnabled = true, disabled = false }: HarnessProps) {
  control = useRecipient({ network, lookupsEnabled, disabled, onLinkAmount, resolve });
  return <RecipientField control={control} disabled={disabled} />;
}

/** Show the field; what comes back shows the same field again with other props. */
function show(props: HarnessProps = {}) {
  const view = render(<Harness {...props} />);
  return { ...view, update: (next: HarnessProps) => view.rerender(<Harness {...next} />) };
}

const input = () => screen.getByLabelText("Recipient") as HTMLInputElement;
const type = (value: string) => fireEvent.change(input(), { target: { value } });
const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const page = () => document.body.textContent;

/** Type a name and let its lookup answer. */
async function lookUp(name: string) {
  type(name);
  await wait(400);
}

beforeEach(() => {
  vi.useFakeTimers();
  resolve = vi.fn<typeof resolveName>(async () => agreed());
  onLinkAmount = vi.fn<(photons: bigint) => void>();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("what the field says", () => {
  it("shows an empty field with its placeholder", () => {
    show();
    expect(input().placeholder).toBe("Address or name.rxd");
    expect(control.state).toEqual({ kind: "empty" });
    expect(page()).toBe("Recipient");
  });

  it("gives the reader's reason for text it can't use", () => {
    show();
    type(P2SH_ADDRESS);
    expect(screen.getByText(/P2PKH addresses only/)).toBeTruthy();
    expect(control.address).toBeNull();
  });

  it("says nothing under an address", () => {
    show();
    type(ADDRESS);
    expect(page()).toBe("Recipient");
  });

  it("says when lookups are off", () => {
    show({ lookupsEnabled: false });
    type("ryan.rxd");
    expect(screen.getByText("Name lookups are off. Turn them on in Settings.")).toBeTruthy();
  });

  it("says when a name is being looked up", () => {
    show();
    type("ryan.rxd");
    expect(screen.getByText("Looking up ryan.rxd…")).toBeTruthy();
    expect(control.address).toBeNull();
  });

  it("shows the full address both lookups agree on, and until when it is registered", async () => {
    resolve.mockResolvedValue(agreed(ADDRESS, { expires: Date.UTC(2028, 2, 14, 12) / 1000 }));
    show();
    await lookUp("ryan.rxd");
    expect(screen.getByText("ryan.rxd pays to")).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(screen.getByText("Both lookups agree")).toBeTruthy();
    expect(screen.getByText("Registered until 14 March 2028")).toBeTruthy();
    expect(control.address).toBe(ADDRESS);
    expect(control.payingName).toBe("ryan.rxd");
  });

  it("leaves the date out when there is none", async () => {
    show();
    await lookUp("ryan.rxd");
    expect(screen.queryByText(/Registered until/)).toBeNull();
  });

  it("asks to check the address when only one server answered", async () => {
    resolve.mockResolvedValue(single());
    show();
    await lookUp("ryan.rxd");
    expect(screen.getByText("ryan.rxd pays to")).toBeTruthy();
    expect(screen.getByText(ADDRESS)).toBeTruthy();
    expect(screen.queryByText("Both lookups agree")).toBeNull();
    expect(
      screen.getByText("Only rxdexplorer.com answered. Check this address with the person you are paying."),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use this address" })).toBeTruthy();
  });

  it("shows what each server said when they disagree", async () => {
    resolve.mockResolvedValue({
      status: "conflict",
      answers: [
        { host: HOSTS[0], address: ADDRESS },
        { host: HOSTS[1], address: "unregistered" },
      ],
    });
    show();
    await lookUp("ryan.rxd");
    expect(
      screen.getByText("The two lookups disagree about ryan.rxd, so it can't be paid by name."),
    ).toBeTruthy();
    expect(screen.getByText(`rxdexplorer.com: ${ADDRESS}`)).toBeTruthy();
    expect(screen.getByText("radiantcore.org: not registered")).toBeTruthy();
    expect(control.address).toBeNull();
  });

  it("says when no one has registered the name", async () => {
    resolve.mockResolvedValue({ status: "notfound" });
    show();
    await lookUp("ryan.rxd");
    expect(screen.getByText("No one has registered ryan.rxd")).toBeTruthy();
    expect(control.address).toBeNull();
  });

  it("says when neither server answered", async () => {
    resolve.mockResolvedValue({ status: "unavailable" });
    show();
    await lookUp("ryan.rxd");
    expect(
      screen.getByText("Couldn't look up ryan.rxd. Check your connection, or paste the address"),
    ).toBeTruthy();
    expect(control.address).toBeNull();
  });

  it("lets a long name wrap inside its note", async () => {
    resolve.mockResolvedValue({ status: "notfound" });
    show();
    const name = `${"a".repeat(63)}.rxd`;
    await lookUp(name);
    const { classList } = screen.getByText(`No one has registered ${name}`);
    expect([...classList]).toEqual(expect.arrayContaining(["min-w-0", "wrap-anywhere"]));
  });

  it("warns about a name in its grace period", async () => {
    resolve.mockResolvedValue(agreed(ADDRESS, { inGrace: true }));
    show();
    await lookUp("ryan.rxd");
    expect(screen.getByText("ryan.rxd pays to")).toBeTruthy();
    expect(screen.getByText("This name has expired and is in its 30 day grace period.")).toBeTruthy();
  });
});

describe("which address may be paid", () => {
  it("pays a typed address without asking anyone", async () => {
    show();
    await lookUp(ADDRESS);
    expect(control.address).toBe(ADDRESS);
    expect(control.payingName).toBeNull();
    expect(await control.confirmUnchanged()).toBe(true);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("asks 400 ms after typing stops, once", async () => {
    show();
    for (let end = 1; end <= "ryan.rxd".length; end++) {
      type("ryan.rxd".slice(0, end));
      await wait(100);
    }
    await wait(299);
    expect(resolve).not.toHaveBeenCalled();
    await wait(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0]).toBe("ryan.rxd");
  });

  it("never shows an answer for older text", async () => {
    const answers: Record<string, (r: NameResolution) => void> = {};
    resolve.mockImplementation((name) => new Promise((r) => (answers[name] = r)));
    show();
    await lookUp("ryan.rxd");
    await lookUp("anna.rxd");
    expect(resolve.mock.calls[0][1]?.signal?.aborted).toBe(true);

    await act(async () => answers["ryan.rxd"](agreed(ADDRESS)));
    expect(screen.queryByText(ADDRESS)).toBeNull();
    expect(control.address).toBeNull();

    await act(async () => answers["anna.rxd"](agreed(SECOND_ADDRESS)));
    expect(screen.getByText("anna.rxd pays to")).toBeTruthy();
    expect(control.address).toBe(SECOND_ADDRESS);
  });

  it("has no address for a single answer until it is accepted", async () => {
    resolve.mockResolvedValue(single());
    show();
    await lookUp("ryan.rxd");
    expect(control.address).toBeNull();
    expect(control.payingName).toBeNull();
    fireEvent.click(screen.getByText("Use this address"));
    expect(control.address).toBe(ADDRESS);
    expect(control.payingName).toBe("ryan.rxd");
    expect(screen.queryByText("Use this address")).toBeNull();
  });

  it("forgets the acceptance when the text changes", async () => {
    resolve.mockResolvedValue(single());
    show();
    await lookUp("ryan.rxd");
    fireEvent.click(screen.getByText("Use this address"));
    await lookUp("ryan.rx");
    await lookUp("ryan.rxd");
    expect(control.address).toBeNull();
    expect(screen.getByText("Use this address")).toBeTruthy();
  });

  it("asks afresh for a name that was left and typed again", async () => {
    show();
    await lookUp("ryan.rxd");
    type("anna.rxd");
    type("ryan.rxd");
    expect(control.address).toBeNull();
    resolve.mockResolvedValue(agreed(SECOND_ADDRESS));
    await wait(400);
    expect(control.address).toBe(SECOND_ADDRESS);
  });

  it("asks nothing with lookups off", async () => {
    show({ lookupsEnabled: false });
    await lookUp("ryan.rxd");
    expect(control.address).toBeNull();
    expect(await control.confirmUnchanged()).toBe(false);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("asks nothing on testnet", async () => {
    show({ network: "testnet" });
    await lookUp("ryan.rxd");
    expect(control.state).toEqual({ kind: "invalid", reason: "Names work on mainnet only." });
    expect(resolve).not.toHaveBeenCalled();
  });

  it("replaces a pasted radiant: link by its address and hands the amount on", () => {
    show();
    type(`radiant:${ADDRESS}?amount=1.5`);
    expect(input().value).toBe(ADDRESS);
    expect(control.address).toBe(ADDRESS);
    expect(onLinkAmount).toHaveBeenCalledTimes(1);
    expect(onLinkAmount).toHaveBeenCalledWith(150_000_000n);
  });
});

describe("a disabled field", () => {
  const useButton = () => screen.getByRole("button", { name: "Use this address" }) as HTMLButtonElement;

  it("a disabled field takes no typing and offers no 'Use this address'", async () => {
    resolve.mockResolvedValue(single());
    const { update } = show();
    await lookUp("ryan.rxd");
    update({ disabled: true });
    expect(input().disabled).toBe(true);
    expect([...input().classList]).toEqual(
      expect.arrayContaining(["disabled:opacity-60", "disabled:cursor-not-allowed"]),
    );
    expect(useButton().disabled).toBe(true);

    type("anna.rxd");
    type(`radiant:${ADDRESS}?amount=1.5`);
    fireEvent.click(useButton());
    act(() => control.accept());
    expect(input().value).toBe("ryan.rxd");
    expect(onLinkAmount).not.toHaveBeenCalled();
    expect(control.address).toBeNull();

    update({ disabled: false });
    expect(input().disabled).toBe(false);
    fireEvent.click(useButton());
    expect(control.address).toBe(ADDRESS);
  });

  it("comes back with the answer it had, accepted as it was, without asking again", async () => {
    resolve.mockResolvedValue(single());
    const { update } = show();
    await lookUp("ryan.rxd");
    fireEvent.click(useButton());
    const before = control.state;
    for (const disabled of [true, false]) {
      update({ disabled });
      await wait(1000);
      expect(control.state).toEqual(before);
      expect(control.address).toBe(ADDRESS);
    }
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("starts no lookup while disabled, and starts it when it is enabled again", async () => {
    const { update } = show();
    type("ryan.rxd");
    await wait(300);
    update({ disabled: true });
    await wait(1000);
    expect(resolve).not.toHaveBeenCalled();
    expect(screen.getByText("Looking up ryan.rxd…")).toBeTruthy();

    update({ disabled: false });
    await wait(400);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(control.address).toBe(ADDRESS);
  });

  it("takes no answer to a lookup that was out when it was disabled, and asks again after", async () => {
    let answer!: (r: NameResolution) => void;
    resolve.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    resolve.mockResolvedValue(agreed(SECOND_ADDRESS));
    const { update } = show();
    await lookUp("ryan.rxd");
    update({ disabled: true });
    expect(resolve.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => answer(agreed(ADDRESS)));
    expect(control.address).toBeNull();

    update({ disabled: false });
    expect(control.address).toBeNull();
    await wait(400);
    expect(control.address).toBe(SECOND_ADDRESS);
  });

  it("keeps the new answer of a re-check that ran while it was disabled", async () => {
    const { update } = show();
    await lookUp("ryan.rxd");
    const pressed = control;
    update({ disabled: true });
    resolve.mockResolvedValue(agreed(SECOND_ADDRESS));
    let same!: boolean;
    await act(async () => void (same = await pressed.confirmUnchanged()));
    expect(same).toBe(false);
    update({ disabled: false });
    await wait(1000);
    expect(control.address).toBe(SECOND_ADDRESS);
    expect(resolve).toHaveBeenCalledTimes(2);
  });

});

describe("a field that goes away", () => {
  it("drops a lookup that is still out when the field goes away", async () => {
    const printed = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    let answer!: (r: NameResolution) => void;
    resolve.mockImplementation(() => new Promise((r) => (answer = r)));
    const { unmount } = show();
    await lookUp("ryan.rxd");
    const last = control;
    unmount();
    expect(resolve.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => answer(agreed()));
    await wait(1000);
    expect(control).toBe(last); // nothing was set: the field did not render again
    expect(resolve).toHaveBeenCalledTimes(1);
    for (const spy of printed) {
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    }
  });
});

describe("confirmUnchanged", () => {
  /** Press Review: the answer, once React has settled. */
  async function confirm(from = control): Promise<boolean> {
    let same!: boolean;
    await act(async () => void (same = await from.confirmUnchanged()));
    return same;
  }

  it("confirms an unchanged name", async () => {
    show();
    await lookUp("ryan.rxd");
    expect(await confirm()).toBe(true);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls[1][0]).toBe("ryan.rxd");
  });

  it("refuses, and shows the new state, when the name was re-pointed", async () => {
    show();
    await lookUp("ryan.rxd");
    resolve.mockResolvedValue(agreed(SECOND_ADDRESS));
    expect(await confirm()).toBe(false);
    expect(screen.getByText(SECOND_ADDRESS)).toBeTruthy();
    expect(screen.queryByText(ADDRESS)).toBeNull();
    expect(control.address).toBe(SECOND_ADDRESS);
  });

  it("refuses when a server has gone silent since", async () => {
    show();
    await lookUp("ryan.rxd");
    resolve.mockResolvedValue(single());
    expect(await confirm()).toBe(false);
    expect(control.address).toBeNull();
    expect(screen.getByText("Use this address")).toBeTruthy();
  });

  it("forgets the acceptance when a single answer was re-pointed", async () => {
    resolve.mockResolvedValue(single());
    show();
    await lookUp("ryan.rxd");
    fireEvent.click(screen.getByText("Use this address"));
    resolve.mockResolvedValue(single(SECOND_ADDRESS));
    expect(await confirm()).toBe(false);
    expect(control.address).toBeNull();
  });

  it("refuses when the field was edited after the render that pressed Review", async () => {
    show();
    await lookUp("ryan.rxd");
    const pressed = control;
    type("anna.rxd");
    type("ryan.rxd"); // even back to the same text
    expect(await confirm(pressed)).toBe(false);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it("refuses when the field is edited while it asks", async () => {
    show();
    await lookUp("ryan.rxd");
    let answer!: (r: NameResolution) => void;
    resolve.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const asked = control.confirmUnchanged();
    type(SECOND_ADDRESS);
    await act(async () => answer(agreed()));
    expect(await asked).toBe(false);
    expect(control.address).toBe(SECOND_ADDRESS);
  });
});
