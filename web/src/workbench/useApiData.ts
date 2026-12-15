import { useCallback, useEffect, useRef, useState } from "react";

export interface ApiState<T> {
  /**
   * The last successful result for the current dependencies. A failed
   * refresh keeps it (see `stale`); changing the dependencies clears it so
   * rows of a different entity or filter are never shown.
   */
  data: T | null;
  /** True only while there is no data yet for the current dependencies. */
  loading: boolean;
  /** The latest load error, reported alongside any retained `data`. */
  error: string | null;
  /** True while a background refresh of already-loaded data is in flight. */
  refreshing: boolean;
  /** True when `data` is from an earlier load and the latest refresh failed. */
  stale: boolean;
  refresh: () => Promise<void>;
}

/** The stored state of one `useApiData` instance. */
export interface ApiDataSnapshot<T> {
  /** Dependency key that `data` and `error` belong to. */
  readonly key: string;
  readonly data: T | null;
  readonly error: string | null;
  readonly inFlight: boolean;
}

export type ApiDataView<T> = Omit<ApiState<T>, "refresh">;

export function initialApiDataSnapshot<T>(key: string): ApiDataSnapshot<T> {
  return { key, data: null, error: null, inFlight: true };
}

/** A load started for `key`. Data is kept only when it belongs to `key`. */
export function apiDataLoadStarted<T>(
  snapshot: ApiDataSnapshot<T>,
  key: string,
): ApiDataSnapshot<T> {
  if (snapshot.key !== key) return initialApiDataSnapshot<T>(key);
  return { ...snapshot, inFlight: true };
}

export function apiDataLoadSucceeded<T>(key: string, data: T): ApiDataSnapshot<T> {
  return { key, data, error: null, inFlight: false };
}

/** A failed load keeps the previous data for the same key and records the error. */
export function apiDataLoadFailed<T>(
  snapshot: ApiDataSnapshot<T>,
  key: string,
  error: string,
): ApiDataSnapshot<T> {
  const data = snapshot.key === key ? snapshot.data : null;
  return { key, data, error, inFlight: false };
}

/**
 * Projects the stored snapshot for the dependency key being rendered. A
 * snapshot for an older key renders as a fresh load, so the previous
 * entity's data never appears for the new one, not even for one render.
 */
export function projectApiData<T>(snapshot: ApiDataSnapshot<T>, key: string): ApiDataView<T> {
  if (snapshot.key !== key) {
    return { data: null, loading: true, error: null, refreshing: false, stale: false };
  }
  const hasData = snapshot.data !== null;
  return {
    data: snapshot.data,
    loading: snapshot.inFlight && !hasData,
    error: snapshot.error,
    refreshing: snapshot.inFlight && hasData,
    stale: hasData && snapshot.error !== null,
  };
}

/**
 * Loads `fn` when the dependencies change and on `refresh()`.
 *
 * `loading` is true only until the first result for the current dependencies
 * arrives; later refreshes report `refreshing` and keep the data on screen. A
 * failed refresh keeps the data and reports `error` and `stale` beside it.
 */
export function useApiData<T>(
  fn: () => Promise<T>,
  deps: ReadonlyArray<unknown> = [],
): ApiState<T> {
  const dependencyKey = JSON.stringify(deps);
  const [snapshot, setSnapshot] = useState<ApiDataSnapshot<T>>(() =>
    initialApiDataSnapshot<T>(dependencyKey),
  );
  const fnRef = useRef(fn);
  const keyRef = useRef(dependencyKey);
  const requestIdRef = useRef(0);

  useEffect(() => {
    fnRef.current = fn;
  }, [fn]);

  const refresh = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    const key = keyRef.current;
    setSnapshot((current) => apiDataLoadStarted(current, key));
    try {
      const result = await fnRef.current();
      if (requestId !== requestIdRef.current) return;
      setSnapshot(apiDataLoadSucceeded(key, result));
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      const message = err instanceof Error ? err.message : String(err);
      setSnapshot((current) => apiDataLoadFailed(current, key, message));
    }
  }, []);

  useEffect(() => {
    keyRef.current = dependencyKey;
    const loadTimer = window.setTimeout(() => {
      void refresh();
    }, 0);
    return () => {
      window.clearTimeout(loadTimer);
      requestIdRef.current += 1;
    };
  }, [dependencyKey, refresh]);

  return { ...projectApiData(snapshot, dependencyKey), refresh };
}
