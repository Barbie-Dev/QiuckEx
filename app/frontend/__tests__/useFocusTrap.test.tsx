// @vitest-environment jsdom
//
// Keyboard and focus behaviour shared by every modal (#776): focus moves into
// the dialog on open, Tab/Shift+Tab wrap inside it, Escape dismisses it, and
// focus returns to the trigger once it closes.
import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useFocusTrap } from "@/hooks/useFocusTrap";

function Harness({ onClose }: { onClose: () => void }) {
  const [open, setOpen] = useState(false);
  const modalRef = useFocusTrap<HTMLDivElement>(open, () => {
    setOpen(false);
    onClose();
  });

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      {open && (
        <div ref={modalRef} role="dialog" aria-modal="true" aria-label="Test dialog">
          <button type="button">First</button>
          <input aria-label="Middle field" />
          <button type="button">Last</button>
        </div>
      )}
    </>
  );
}

describe("useFocusTrap modal behaviour", () => {
  it("moves focus to the first control when the dialog opens", () => {
    render(<Harness onClose={() => {}} />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  });

  it("wraps Tab from the last control back to the first", () => {
    render(<Harness onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Open dialog" }));

    const last = screen.getByRole("button", { name: "Last" });
    act(() => last.focus());
    fireEvent.keyDown(document, { key: "Tab" });

    expect(screen.getByRole("button", { name: "First" })).toHaveFocus();
  });

  it("wraps Shift+Tab from the first control back to the last", () => {
    render(<Harness onClose={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Open dialog" }));

    const first = screen.getByRole("button", { name: "First" });
    act(() => first.focus());
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(screen.getByRole("button", { name: "Last" })).toHaveFocus();
  });

  it("dismisses on Escape and calls onClose", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Open dialog" }));

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("restores focus to the trigger button after closing", () => {
    render(<Harness onClose={() => {}} />);
    const trigger = screen.getByRole("button", { name: "Open dialog" });
    trigger.focus();
    fireEvent.click(trigger);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(trigger).toHaveFocus();
  });
});
