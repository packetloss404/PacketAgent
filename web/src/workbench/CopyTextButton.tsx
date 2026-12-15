import { useEffect, useState } from "react";

import { copyTextToClipboard } from "./clipboard";
import { I } from "./icons";

type CopyState = "idle" | "copied" | "failed";

/**
 * Small copy button with an announced result. The status text sits in a polite
 * live region so screen-reader users hear "Copied" or the failure.
 */
export function CopyTextButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<CopyState>("idle");

  useEffect(() => {
    if (state === "idle") return;
    const handle = window.setTimeout(() => setState("idle"), 2500);
    return () => window.clearTimeout(handle);
  }, [state]);

  return (
    <>
      <button
        type="button"
        className="btn btn-sm"
        onClick={() => {
          copyTextToClipboard(text).then(
            () => setState("copied"),
            () => setState("failed"),
          );
        }}
      >
        {state === "copied" ? <I.check size={11} /> : <I.copy size={11} />}{" "}
        {state === "copied" ? "Copied" : label}
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {state === "copied" ? "Copied to clipboard" : state === "failed" ? "Copy failed" : ""}
      </span>
      {state === "failed" ? (
        <span className="mono" style={{ fontSize: 10.5, color: "var(--danger)" }}>
          Copy failed; select the URL and copy it manually.
        </span>
      ) : null}
    </>
  );
}
