import { useCallback, useSyncExternalStore } from "react";

/** Below this width the sidebar becomes an off-canvas drawer (keep in sync with workbench.css). */
export const DRAWER_BREAKPOINT_PX = 860;
export const DRAWER_MEDIA_QUERY = `(max-width: ${DRAWER_BREAKPOINT_PX - 1}px)`;

function matches(query: string): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(query).matches
    : false;
}

/** Subscribe to a CSS media query. Server render and non-DOM tests report `false`. */
export function useMediaQuery(query: string): boolean {
  // A stable subscribe keeps useSyncExternalStore from re-adding the listener
  // on every render.
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return () => undefined;
      }
      const list = window.matchMedia(query);
      list.addEventListener("change", onChange);
      return () => list.removeEventListener("change", onChange);
    },
    [query],
  );
  return useSyncExternalStore(
    subscribe,
    () => matches(query),
    () => false,
  );
}
