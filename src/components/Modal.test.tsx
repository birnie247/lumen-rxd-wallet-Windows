// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Modal } from "./ui";

afterEach(cleanup);

function open(busy: boolean) {
  const onClose = vi.fn();
  const { container } = render(
    <Modal title="Confirm transaction" onClose={onClose} busy={busy}>
      <p>body</p>
    </Modal>,
  );
  const backdrop = container.firstElementChild as HTMLElement;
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
});
