"use client";

import { useEffect, useId, useRef, useState } from "react";

type InlineConfirmProps = {
  label: string;
  /** Names the button when the label alone is repeated, as on each row of a list. */
  ariaLabel?: string;
  question: string;
  confirmLabel: string;
  disabled?: boolean;
  describedBy?: string;
  onConfirm: () => void;
};

/** A button that asks before acting. Focus moves to Cancel, and back to the button on cancel. */
export function InlineConfirm({ label, ariaLabel, question, confirmLabel, disabled, describedBy, onConfirm }: InlineConfirmProps) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const questionId = useId();

  useEffect(() => {
    if (open) cancelRef.current?.focus();
    else if (wasOpen.current) triggerRef.current?.focus();
    wasOpen.current = open;
  }, [open]);

  if (!open) {
    return (
      <button
        ref={triggerRef}
        type="button"
        className="btn"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
        onClick={() => setOpen(true)}
      >
        {label}
      </button>
    );
  }
  return (
    <div
      className="confirm"
      role="group"
      aria-labelledby={questionId}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
    >
      <span id={questionId}>{question}</span>
      <button
        type="button"
        className="btn"
        disabled={disabled}
        onClick={() => {
          setOpen(false);
          onConfirm();
        }}
      >
        {confirmLabel}
      </button>
      <button ref={cancelRef} type="button" className="btn" onClick={() => setOpen(false)}>
        Cancel
      </button>
    </div>
  );
}
