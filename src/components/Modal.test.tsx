// @vitest-environment jsdom
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { Modal } from "./ui";

afterEach(cleanup);

function open(busy: boolean) {
  const onClose = vi.fn();
  render(
    <Modal title="Confirm transaction" onClose={onClose} busy={busy}>
      <p>body</p>
    </Modal>,
  );
  const backdrop = screen.getByRole("dialog").parentElement as HTMLElement;
  return { onClose, backdrop };
}

describe("Modal", () => {
  it("closes on Escape, the backdrop and the close button when idle", () => {
    const { onClose, backdrop } = open(false);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(backdrop);
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("cannot be dismissed while it is busy, so a running payment is never hidden", () => {
    const { onClose, backdrop } = open(true);
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.mouseDown(backdrop);
    fireEvent.click(screen.getByLabelText("Close"));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("is a modal dialog named by its title, to a screen reader", () => {
    open(false);
    expect(screen.getByRole("dialog", { name: "Confirm transaction" }).getAttribute("aria-modal")).toBe("true");
  });
});

/** A page of the wallet: a button that opens a dialog, and a field beside it. */
function Page({ children, busy = false }: { children?: ReactNode; busy?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <main>
      <button onClick={() => setOpen(true)}>Show QR code</button>
      <input aria-label="Amount" />
      {open && (
        <Modal title="Receive RXD" onClose={() => setOpen(false)} busy={busy}>
          {children}
        </Modal>
      )}
    </main>
  );
}

/** Opens the page's dialog as the keyboard does: its button has the focus when it is pressed. */
function openFromPage(children?: ReactNode, options: { busy?: boolean; strict?: boolean } = {}) {
  render(<Page busy={options.busy}>{children}</Page>, { reactStrictMode: options.strict });
  const opener = screen.getByText("Show QR code");
  opener.focus();
  fireEvent.click(opener);
  return { opener, dialog: screen.getByRole("dialog", { name: "Receive RXD" }) };
}

/** Whether the keyboard, the mouse and a screen reader are kept from this element. */
const inert = (el: Element) => el.closest("[inert]") !== null;

describe("the focus when a dialog opens", () => {
  it("moves into the dialog", () => {
    const { dialog } = openFromPage(<button>Copy</button>);
    expect(document.activeElement).toBe(dialog);
  });

  it("stays on the field the dialog focuses itself", () => {
    openFromPage(<input aria-label="Password" autoFocus />);
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
  });

  it("stays on that field when React runs each effect twice, as it does in development", () => {
    openFromPage(<input aria-label="Password" autoFocus />, { strict: true });
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
  });

  it("stays in the dialog when the control that had it goes away", () => {
    // As when the recovery phrase takes the place of the password and its button.
    const view = render(
      <Modal title="Recovery phrase" onClose={vi.fn()}>
        <button>Reveal</button>
      </Modal>,
    );
    screen.getByText("Reveal").focus();
    view.rerender(
      <Modal title="Recovery phrase" onClose={vi.fn()}>
        <p>abandon ability able</p>
      </Modal>,
    );
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });
});

describe("Tab in an open dialog", () => {
  const buttons = (
    <>
      <button>Copy</button>
      <button>View in explorer</button>
    </>
  );
  /** Presses Tab where the focus is. False if the dialog moved the focus itself, true if that is left to the browser. */
  const tab = (shiftKey = false) => fireEvent.keyDown(document.activeElement!, { key: "Tab", shiftKey });

  it("goes from the last control round to the first", () => {
    openFromPage(buttons);
    screen.getByText("View in explorer").focus();
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Close"));
  });

  it("goes back from the first control round to the last", () => {
    openFromPage(buttons);
    screen.getByLabelText("Close").focus();
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByText("View in explorer"));
  });

  it("goes from the dialog itself to the first control, and back to the last", () => {
    const { dialog } = openFromPage(buttons);
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Close"));
    dialog.focus();
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByText("View in explorer"));
  });

  it("comes back into the dialog when nothing has the focus", () => {
    // As when a button is switched off while what it started runs: a browser takes the focus from it.
    openFromPage(buttons);
    const loseFocus = () => (document.activeElement as HTMLElement).blur();
    loseFocus();
    expect(document.activeElement).toBe(document.body);
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Close"));

    loseFocus();
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByText("View in explorer"));
  });

  it("is left to the browser between two controls of the dialog", () => {
    openFromPage(buttons);
    screen.getByText("Copy").focus();
    expect(tab()).toBe(true);
    expect(tab(true)).toBe(true);
    expect(document.activeElement).toBe(screen.getByText("Copy"));
  });

  it("passes over controls that are switched off or hidden", () => {
    // As while a payment is being sent: only the password field is left to stop on.
    openFromPage(
      <>
        <input aria-label="Password" autoFocus />
        <button disabled>Back</button>
        <input type="file" hidden />
      </>,
      { busy: true },
    );
    expect(tab()).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
  });

  it("stays on a dialog that has nothing to stop on", () => {
    const { dialog } = openFromPage(<p>Sending…</p>, { busy: true });
    expect(tab()).toBe(false);
    expect(tab(true)).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });
});

describe("the page behind an open dialog", () => {
  it("is inert while the dialog is open, and in reach again once it has closed", () => {
    const { opener, dialog } = openFromPage(<button>Copy</button>);
    expect(inert(opener)).toBe(true);
    expect(inert(screen.getByLabelText("Amount"))).toBe(true);
    expect(inert(dialog)).toBe(false);

    fireEvent.click(screen.getByLabelText("Close"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(inert(opener)).toBe(false);
    expect(inert(screen.getByLabelText("Amount"))).toBe(false);
  });

  it("is inert when React runs each effect twice, as it does in development", () => {
    const { opener, dialog } = openFromPage(<button>Copy</button>, { strict: true });
    expect(inert(opener)).toBe(true);
    expect(inert(dialog)).toBe(false);
  });

  it("is in reach again by the time the screen that replaces it focuses a field of its own", () => {
    // The wallet locks under an open dialog: the unlock screen focuses its password field as it appears.
    let lock!: () => void;
    let inertWhenFocused: boolean | null = null;
    function Wallet() {
      const [locked, setLocked] = useState(false);
      lock = () => setLocked(true);
      if (locked) {
        return <input aria-label="Password" autoFocus onFocus={(e) => (inertWhenFocused = inert(e.target))} />;
      }
      return (
        <Modal title="Receive RXD" onClose={vi.fn()}>
          <button>Copy</button>
        </Modal>
      );
    }
    const { container } = render(<Wallet />);
    expect(inert(container)).toBe(true);

    act(() => lock());
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    expect(inertWhenFocused).toBe(false);
  });
});

describe("the focus when a dialog closes", () => {
  it("goes back to the button that opened it", () => {
    const { opener, dialog } = openFromPage(<button>Copy</button>);
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("goes back to a button that was switched off while its dialog was prepared", () => {
    // "Review & send" is off while the wallet asks the server, and a browser
    // takes the focus from a button that is off.
    let ready!: () => void;
    function Send() {
      const [step, setStep] = useState<"form" | "preparing" | "review">("form");
      ready = () => setStep("review");
      return (
        <main>
          <button disabled={step !== "form"} onClick={() => setStep("preparing")}>
            Review and send
          </button>
          {step === "review" && (
            <Modal title="Confirm transaction" onClose={() => setStep("form")}>
              <input aria-label="Password" autoFocus />
            </Modal>
          )}
        </main>
      );
    }
    render(<Send />);
    const review = screen.getByText("Review and send");
    review.focus();
    fireEvent.click(review);
    review.blur();
    expect(document.activeElement).toBe(document.body);

    act(() => ready());
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(review);
  });

  it("is not given to a field that merely had it some time before", () => {
    // On a Mac a button that is clicked takes no focus: nothing has it as the
    // dialog opens, and what had it last is a field the user left long ago.
    render(<Page />);
    const amount = screen.getByLabelText("Amount");
    amount.focus();
    amount.blur();
    fireEvent.click(screen.getByText("Show QR code"));

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("the button that has the focus again", () => {
  /** A dialog opened from the page's button and closed with its X: the button has the focus again. */
  function closed() {
    const { opener } = openFromPage(<button>Copy</button>);
    fireEvent.click(screen.getByLabelText("Close"));
    expect(document.activeElement).toBe(opener);
    return opener;
  }
  /** One more key-down of a key that is held. False if it was kept from pressing the button. */
  const held = (on: HTMLElement, key: string) => fireEvent.keyDown(on, { key, repeat: true });

  it("is not pressed by Enter still held down from the button that closed the dialog", () => {
    const opener = closed();
    expect(held(opener, "Enter")).toBe(false);
    expect(held(opener, "Enter")).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("is pressed as usual once that key has been let go", () => {
    const opener = closed();
    fireEvent.keyUp(opener, { key: "Enter" });
    expect(fireEvent.keyDown(opener, { key: "Enter" })).toBe(true);
    expect(held(opener, "Enter")).toBe(true);
  });

  it("is pressed as usual once the focus has left it and come back", () => {
    const opener = closed();
    opener.blur();
    opener.focus();
    expect(held(opener, "Enter")).toBe(true);
  });

  it("takes any other key that is held, and a new press of Enter", () => {
    const opener = closed();
    expect(held(opener, "Backspace")).toBe(true);
    expect(fireEvent.keyDown(opener, { key: "Enter" })).toBe(true);
  });
});

describe("a click on the dimmed page around a dialog", () => {
  /** False if the click was kept from moving the focus, as a browser does for a click on what cannot have it. */
  const clickOutside = () => fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);

  it("closes it, and the focus goes back to the button that opened it", () => {
    const { opener } = openFromPage(<button>Copy</button>);
    expect(clickOutside()).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("leaves the focus where it is in a dialog that is busy", () => {
    openFromPage(<input aria-label="Password" autoFocus />, { busy: true });
    expect(clickOutside()).toBe(false);
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
  });

  it("is not a click inside the dialog, which moves the focus as always", () => {
    openFromPage(<input aria-label="Password" />);
    expect(fireEvent.mouseDown(screen.getByLabelText("Password"))).toBe(true);
    expect(fireEvent.mouseDown(screen.getByRole("dialog"))).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});

describe("a dialog that opens over another", () => {
  /**
   * The QR code dialog with the payment review opened over it. As in the app,
   * each is drawn by its own part of the page: the review comes and goes
   * without the QR code being drawn again.
   */
  function stack() {
    const closeUnder = vi.fn();
    const closeOver = vi.fn();
    let showOver!: (open: boolean) => void;
    function Review() {
      const [open, setOpen] = useState(false);
      showOver = setOpen;
      return open ? (
        <Modal title="Confirm transaction" onClose={closeOver}>
          <input aria-label="Password" autoFocus />
          <button>Back</button>
        </Modal>
      ) : null;
    }
    const page = () => (
      <main>
        <button>Show QR code</button>
        {/* A new onClose each time it is drawn, as the app's dialogs have: it then listens for keys afresh. */}
        <Modal title="Receive RXD" onClose={() => closeUnder()}>
          <button>Copy</button>
        </Modal>
        <Review />
      </main>
    );
    const view = render(page());
    screen.getByText("Copy").focus();
    act(() => showOver(true));
    return {
      closeUnder,
      closeOver,
      closeReview: () => act(() => showOver(false)),
      drawAgain: () => view.rerender(page()),
      under: screen.getByRole("dialog", { name: "Receive RXD" }),
      over: screen.getByRole("dialog", { name: "Confirm transaction" }),
    };
  }

  it("has the focus, and the one under it is inert with the page", () => {
    const { under, over } = stack();
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
    expect(inert(over)).toBe(false);
    expect(inert(under)).toBe(true);
    expect(inert(screen.getByText("Show QR code"))).toBe(true);
  });

  it("keeps the focus when the one under it is drawn again", () => {
    const { drawAgain } = stack();
    drawAgain();
    expect(document.activeElement).toBe(screen.getByLabelText("Password"));
  });

  it("is the only one Escape closes", () => {
    const { closeUnder, closeOver } = stack();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeOver).toHaveBeenCalledTimes(1);
    expect(closeUnder).not.toHaveBeenCalled();
  });

  it("keeps Tab among its own controls", () => {
    const { over, drawAgain } = stack();
    drawAgain(); // the one under it is now the last to hear a key
    screen.getByText("Back").focus();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(within(over).getByLabelText("Close"));
  });

  it("gives the focus, Tab and Escape back to the one under it when it closes", () => {
    const { closeUnder, closeReview, under } = stack();
    closeReview();
    expect(screen.queryByRole("dialog", { name: "Confirm transaction" })).toBeNull();
    expect(inert(under)).toBe(false);
    expect(inert(screen.getByText("Show QR code"))).toBe(true);
    expect(document.activeElement).toBe(screen.getByText("Copy"));

    expect(fireEvent.keyDown(document.activeElement!, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(within(under).getByLabelText("Close"));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(closeUnder).toHaveBeenCalledTimes(1);
  });
});
