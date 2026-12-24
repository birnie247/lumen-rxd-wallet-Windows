// @vitest-environment jsdom
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { P2SH_ADDRESS, makeWallet, OTHER_ADDRESS } from "../test/fixtures";
import { readQrFromImage, type QrRead } from "../lib/qrPicture";
import type { NameResolution, resolveName } from "../lib/waveNames";
import { RecipientField, useRecipient, type RecipientControl } from "./RecipientField";

// No test here decodes a real picture.
vi.mock("../lib/qrPicture", () => ({ readQrFromImage: vi.fn() }));
const readPicture = vi.mocked(readQrFromImage);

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
  readPicture.mockReset();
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
    expect(page()).toBe("RecipientQR picture");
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
    expect(page()).toBe("RecipientQR picture");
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

describe("a picture of a QR code", () => {
  const NO_CODE = "No QR code was found in that picture.";
  const says = (text: string): QrRead => ({ ok: true, text });
  const noCode: QrRead = { ok: false, reason: NO_CODE };
  const picture = () => new File(["picture"], "code.png", { type: "image/png" });
  const button = () => screen.getByRole("button", { name: /QR picture|Reading…/ }) as HTMLButtonElement;
  const fileInput = () => document.querySelector('input[type="file"]') as HTMLInputElement;

  /** Choose a file, and let its read settle. */
  const choose = (file: File) =>
    act(async () => void fireEvent.change(fileInput(), { target: { files: [file] } }));

  /** Paste, and let any read settle. False when the field took the paste over. */
  async function paste(files: File[], text = "", items: { kind: string; type: string; getAsFile: () => File }[] = []) {
    let untouched!: boolean;
    await act(async () => {
      const getData = (type: string) => (type === "text" || type === "text/plain" ? text : "");
      untouched = fireEvent.paste(input(), { clipboardData: { files, items, getData } });
    });
    return untouched;
  }

  it("opens the file chooser for pictures", () => {
    show();
    const opened = vi.spyOn(fileInput(), "click").mockImplementation(() => {});
    fireEvent.click(button());
    expect(opened).toHaveBeenCalledTimes(1);
    expect(fileInput().accept).toBe("image/png,image/jpeg,image/webp,image/gif,image/bmp");
  });

  it("fills the field with an address read from a chosen picture", async () => {
    readPicture.mockResolvedValue(says(ADDRESS));
    show();
    const file = picture();
    await choose(file);
    expect(readPicture).toHaveBeenCalledTimes(1);
    expect(readPicture.mock.calls[0][0]).toBe(file);
    expect(input().value).toBe(ADDRESS);
    expect(control.address).toBe(ADDRESS);
  });

  it("replaces a link read from a picture by its address and hands the amount on", async () => {
    readPicture.mockResolvedValue(says(`radiant:${ADDRESS}?amount=1.5`));
    show();
    await choose(picture());
    expect(input().value).toBe(ADDRESS);
    expect(onLinkAmount).toHaveBeenCalledTimes(1);
    expect(onLinkAmount).toHaveBeenCalledWith(150_000_000n);
  });

  it("fills the field through the screen's own setText", async () => {
    // The token transfer wraps setText to clear what it said about the last recipient.
    const edited = vi.fn();
    function Wrapping() {
      control = useRecipient({ network: "mainnet", lookupsEnabled: true, onLinkAmount, resolve });
      const setText = (text: string) => {
        edited(text);
        control.setText(text);
      };
      return <RecipientField control={{ ...control, setText }} />;
    }
    readPicture.mockResolvedValue(says(ADDRESS));
    render(<Wrapping />);
    await choose(picture());
    expect(edited.mock.calls).toEqual([[ADDRESS]]);
    expect(input().value).toBe(ADDRESS);
  });

  it("shows the reader's reason for a Bitcoin address and leaves the field as it was", async () => {
    readPicture.mockResolvedValue(says("bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4"));
    show();
    type(ADDRESS);
    await choose(picture());
    expect(screen.getByText("That is a Bitcoin address. Lumen sends RXD only.")).toBeTruthy();
    expect(input().value).toBe(ADDRESS);
    expect(control.address).toBe(ADDRESS);
  });

  it("shows the sentence when no code is found", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    await choose(picture());
    expect(screen.getByText(NO_CODE)).toBeTruthy();
    expect(input().value).toBe("");
  });

  it("clears the reason at the next edit", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    await choose(picture());
    expect(screen.getByText(NO_CODE)).toBeTruthy();
    type(ADDRESS);
    expect(screen.queryByText(NO_CODE)).toBeNull();
  });

  it("clears the reason at the next picture", async () => {
    readPicture.mockResolvedValueOnce(noCode);
    show();
    await choose(picture());
    expect(screen.getByText(NO_CODE)).toBeTruthy();
    readPicture.mockReturnValueOnce(new Promise(() => {}));
    await choose(picture());
    expect(screen.queryByText(NO_CODE)).toBeNull();
  });

  it("says it is reading, and ignores a second picture meanwhile", async () => {
    let answer!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (answer = r)));
    show();
    await choose(picture());
    expect(button().textContent).toBe("Reading…");
    expect(button().disabled).toBe(true);

    await choose(picture());
    // The browser pastes the clipboard's text itself, which this paste event alone does not do.
    expect(await paste([picture()], SECOND_ADDRESS)).toBe(true);
    expect(readPicture).toHaveBeenCalledTimes(1);
    expect(input().value).toBe("");

    await act(async () => answer(says(ADDRESS)));
    expect(input().value).toBe(ADDRESS);
    expect(button().textContent).toBe("QR picture");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["an address", says(ADDRESS)],
    ["no code", noCode],
  ])("drops a picture's answer when the field was edited while it was read: %s", async (_, read) => {
    let answer!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (answer = r)));
    show();
    await choose(picture());
    type(SECOND_ADDRESS);
    await act(async () => answer(read));
    expect(input().value).toBe(SECOND_ADDRESS);
    expect(page()).toBe("RecipientQR picture");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["an address", says(ADDRESS)],
    ["no code", noCode],
  ])("drops a pasted picture and its text when the field was edited while it was read: %s", async (_, read) => {
    let answer!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (answer = r)));
    show();
    await paste([picture()], "ryan.rxd");
    type(SECOND_ADDRESS);
    await act(async () => answer(read));
    expect(input().value).toBe(SECOND_ADDRESS);
    expect(page()).toBe("RecipientQR picture");
    expect(button().disabled).toBe(false);
  });

  it.each([
    ["an address", says(ADDRESS)],
    ["no code", noCode],
  ])("drops a picture's answer when the field has left the screen: %s", async (_, read) => {
    let answer!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (answer = r)));
    // The token transfer's field goes when its confirm step opens; its control stays in use.
    const offer = vi.fn(() => null);
    const setText = vi.fn();
    function Leaving({ shown }: { shown: boolean }) {
      control = useRecipient({ network: "mainnet", lookupsEnabled: true, onLinkAmount, resolve });
      return shown ? <RecipientField control={{ ...control, offer, setText }} /> : null;
    }
    const { rerender } = render(<Leaving shown />);
    await paste([picture()], "ryan.rxd");
    expect(readPicture).toHaveBeenCalledTimes(1);
    rerender(<Leaving shown={false} />);
    await act(async () => answer(read));
    expect(offer).not.toHaveBeenCalled();
    expect(setText).not.toHaveBeenCalled();
    expect(control.text).toBe("");
  });

  it("fills the field in React's strict mode, which mounts it twice", async () => {
    readPicture.mockResolvedValue(says(ADDRESS));
    render(
      <StrictMode>
        <Harness network="mainnet" lookupsEnabled />
      </StrictMode>,
    );
    await choose(picture());
    expect(input().value).toBe(ADDRESS);
    expect(button().textContent).toBe("QR picture");
  });

  it("can read the same file twice in a row", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    const file = picture();
    for (const reads of [1, 2]) {
      // What a browser holds after a choice; it reports no change while this stays the same.
      Object.defineProperty(fileInput(), "value", { configurable: true, writable: true, value: "chosen" });
      await choose(file);
      expect(fileInput().value).toBe("");
      expect(readPicture).toHaveBeenCalledTimes(reads);
    }
  });

  it("uses the code when the clipboard has a QR picture and other text", async () => {
    readPicture.mockResolvedValue(says(ADDRESS));
    show();
    expect(await paste([picture()], "https://example.com/pay")).toBe(false);
    expect(input().value).toBe(ADDRESS);
  });

  it("reads a picture that the clipboard lists only among its items", async () => {
    readPicture.mockResolvedValue(says(ADDRESS));
    show();
    const file = picture();
    expect(await paste([], "", [{ kind: "file", type: file.type, getAsFile: () => file }])).toBe(false);
    expect(readPicture.mock.calls[0][0]).toBe(file);
    expect(input().value).toBe(ADDRESS);
  });

  it("pastes the text when the clipboard's picture holds no code", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    type("old text");
    await paste([picture()], `${ADDRESS}\r\n`); // a spreadsheet ends a cell's text with a line break
    expect(control.text).toBe(ADDRESS);
    expect(control.address).toBe(ADDRESS);
    expect(screen.queryByText(NO_CODE)).toBeNull();
  });

  it("pastes the text when the picture's code is not one this wallet can pay", async () => {
    readPicture.mockResolvedValue(says("https://example.com/pay"));
    show();
    await paste([picture()], ADDRESS);
    expect(input().value).toBe(ADDRESS);
    expect(page()).toBe("RecipientQR picture");
  });

  it("holds pasted text of several lines as the field shows it", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    await paste([picture()], "one\r\ntwo\n");
    expect(control.text).toBe("one two");
    expect(input().value).toBe("one two");
  });

  it("shows the reason when a pasted picture holds no code and there is no text", async () => {
    readPicture.mockResolvedValue(noCode);
    show();
    type(ADDRESS);
    expect(await paste([picture()])).toBe(false);
    expect(screen.getByText(NO_CODE)).toBeTruthy();
    expect(input().value).toBe(ADDRESS);
  });

  it("leaves a paste of text alone", async () => {
    show();
    expect(await paste([], ADDRESS)).toBe(true);
    expect(readPicture).not.toHaveBeenCalled();
  });

  it("leaves a paste of a file that is no picture alone", async () => {
    show();
    expect(await paste([new File(["text"], "notes.txt", { type: "text/plain" })], ADDRESS)).toBe(true);
    expect(readPicture).not.toHaveBeenCalled();
  });

  it("gives what a picture says to the reader only", async () => {
    readPicture.mockResolvedValue(says("ryan.rxd"));
    show();
    await choose(picture());
    expect(input().value).toBe("ryan.rxd");
    expect(screen.getByText("Looking up ryan.rxd…")).toBeTruthy();
    expect(resolve).not.toHaveBeenCalled();
    await wait(400);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve.mock.calls[0][0]).toBe("ryan.rxd");
    expect(control.payingName).toBe("ryan.rxd");
    expect(onLinkAmount).not.toHaveBeenCalled();
  });

  it("fails the check at Review when a picture's answer arrives while it asks", async () => {
    let read!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (read = r)));
    show();
    await lookUp("ryan.rxd");
    await choose(picture());
    let answer!: (r: NameResolution) => void;
    resolve.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const asked = control.confirmUnchanged();
    await act(async () => read(says(SECOND_ADDRESS)));
    // The name itself has not changed: only the picture makes the check fail.
    await act(async () => answer(agreed()));
    expect(await asked).toBe(false);
    expect(control.address).toBe(SECOND_ADDRESS);
  });

  it("looks nothing up for a picture the reader refuses", async () => {
    readPicture.mockResolvedValue(says("https://example.com/ryan.rxd"));
    show();
    await choose(picture());
    await wait(400);
    expect(screen.getByText("That is a web link, not a Radiant address.")).toBeTruthy();
    expect(resolve).not.toHaveBeenCalled();
    expect(onLinkAmount).not.toHaveBeenCalled();
  });

  it("turns the picture button off while the field is disabled", () => {
    const { update } = show();
    const opened = vi.spyOn(fileInput(), "click").mockImplementation(() => {});
    update({ disabled: true });
    expect(button().disabled).toBe(true);
    fireEvent.click(button());
    expect(opened).not.toHaveBeenCalled();

    update({ disabled: false });
    expect(button().disabled).toBe(false);
    fireEvent.click(button());
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it("reads no picture that a file chooser hands over while the field is disabled", async () => {
    readPicture.mockResolvedValue(noCode);
    const { update } = show();
    type(ADDRESS);
    update({ disabled: true });
    // A chooser that was opened just before can still answer.
    await choose(picture());
    expect(readPicture).not.toHaveBeenCalled();
    expect(input().value).toBe(ADDRESS);
    expect(page()).toBe("RecipientQR picture");
  });

  it("leaves a pasted picture alone while the field is disabled", async () => {
    readPicture.mockResolvedValue(noCode);
    const { update } = show();
    type(ADDRESS);
    update({ disabled: true });
    expect(await paste([picture()])).toBe(true);
    expect(await paste([picture()], "ryan.rxd")).toBe(true);
    expect(readPicture).not.toHaveBeenCalled();
    expect(input().value).toBe(ADDRESS);
    expect(page()).toBe("RecipientQR picture");

    // Nothing was kept for later: the next picture is the first one read.
    update({ disabled: false });
    readPicture.mockResolvedValue(says(SECOND_ADDRESS));
    expect(await paste([picture()])).toBe(false);
    expect(readPicture).toHaveBeenCalledTimes(1);
    expect(input().value).toBe(SECOND_ADDRESS);
  });

  it.each([
    ["an address", says(SECOND_ADDRESS), ""],
    ["no code", noCode, ""],
    ["no code, beside pasted text", noCode, "ryan.rxd"],
  ])("drops a picture's answer when the field is disabled by the time it comes: %s", async (_, read, otherText) => {
    let answer!: (read: QrRead) => void;
    readPicture.mockReturnValue(new Promise((r) => (answer = r)));
    // As the screens do: their own setText around the field's, which clears notes of theirs.
    const edited = vi.fn();
    function Wrapping({ disabled = false }: { disabled?: boolean }) {
      control = useRecipient({ network: "mainnet", lookupsEnabled: true, disabled, onLinkAmount, resolve });
      const setText = (text: string) => {
        edited(text);
        control.setText(text);
      };
      return <RecipientField control={{ ...control, setText }} disabled={disabled} />;
    }
    const { rerender } = render(<Wrapping />);
    type(ADDRESS);
    await paste([picture()], otherText);
    expect(button().textContent).toBe("Reading…");
    edited.mockClear();

    rerender(<Wrapping disabled />);
    await act(async () => answer(read));
    expect(edited).not.toHaveBeenCalled();
    expect(input().value).toBe(ADDRESS);
    expect(page()).toBe("RecipientQR picture");

    // Nothing was kept for later.
    rerender(<Wrapping />);
    expect(edited).not.toHaveBeenCalled();
    expect(input().value).toBe(ADDRESS);
    expect(page()).toBe("RecipientQR picture");
    expect(button().disabled).toBe(false);
  });
});
