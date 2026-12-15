export interface RefreshCoalescer {
  /** Asks for a refresh. Requests made while one is in flight collapse into one trailing refresh. */
  request(): void;
  /** Stops scheduling refreshes; an in-flight refresh is left to finish. */
  dispose(): void;
}

/**
 * Coalesces bursts of refresh requests (for example one per streamed event)
 * into at most one refresh in flight plus one trailing refresh, so N
 * requests during a fetch cost two fetches instead of N.
 */
export function createRefreshCoalescer(load: () => Promise<unknown>): RefreshCoalescer {
  let inFlight = false;
  let pending = false;
  let disposed = false;

  const run = () => {
    inFlight = true;
    pending = false;
    void Promise.resolve()
      .then(load)
      .catch(() => {
        // The loader reports its own errors; a failure must not stop later refreshes.
      })
      .finally(() => {
        inFlight = false;
        if (pending && !disposed) run();
      });
  };

  return {
    request() {
      if (disposed) return;
      if (inFlight) {
        pending = true;
        return;
      }
      run();
    },
    dispose() {
      disposed = true;
      pending = false;
    },
  };
}
