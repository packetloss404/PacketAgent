import { useEffect, useId, useRef, type ReactNode } from "react";

export interface ConfirmDialogProps {
  /** Whether the dialog is shown. The caller owns this state. */
  readonly open: boolean;
  /** Short question naming the action and its target, e.g. "Revoke deployment orders-v3?". */
  readonly title: string;
  /** What happens if the user confirms, including whether it can be undone. */
  readonly description?: ReactNode;
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  /** "danger" styles the confirm button for destructive or irreversible actions. */
  readonly tone?: "danger" | "default";
  /** True while the confirmed action is running; disables both buttons. */
  readonly busy?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}

/**
 * Modal confirmation for destructive actions. It uses the native `<dialog>`
 * element in modal mode, so the browser supplies the focus trap, Escape to
 * cancel, an inert page behind the dialog, and focus restoration on close.
 * Focus starts on Cancel so a stray Enter never confirms a destructive action.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "danger",
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
      cancelRef.current?.focus();
    } else if (!open && dialog.open) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className="confirm-dialog"
      aria-labelledby={titleId}
      aria-describedby={description ? descriptionId : undefined}
      onClose={() => {
        // The browser can force-close a modal (a repeated Escape) without a
        // cancelable event; report it so the caller's state stays in sync.
        if (open && !busy) onCancel();
      }}
      onCancel={(event) => {
        // Escape. Keep the element in sync with React state instead of letting
        // the browser close it behind the caller's back.
        event.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <h2 id={titleId} className="confirm-dialog-title">
        {title}
      </h2>
      {description ? (
        <div id={descriptionId} className="confirm-dialog-body">
          {description}
        </div>
      ) : null}
      <div className="confirm-dialog-actions">
        <button ref={cancelRef} type="button" className="btn" onClick={onCancel} disabled={busy}>
          {cancelLabel}
        </button>
        <button
          type="button"
          className={tone === "danger" ? "btn btn-danger" : "btn btn-primary"}
          onClick={onConfirm}
          disabled={busy}
        >
          {busy ? "Working…" : confirmLabel}
        </button>
      </div>
    </dialog>
  );
}
