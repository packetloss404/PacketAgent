import assert from "node:assert/strict";
import test from "node:test";
import {
  apiDataLoadFailed,
  apiDataLoadStarted,
  apiDataLoadSucceeded,
  initialApiDataSnapshot,
  projectApiData,
} from "./useApiData.js";

const KEY = JSON.stringify(["run-1"]);
const OTHER_KEY = JSON.stringify(["run-2"]);

test("the first load reports loading without data", () => {
  const view = projectApiData(initialApiDataSnapshot<string[]>(KEY), KEY);
  assert.deepEqual(view, {
    data: null,
    loading: true,
    error: null,
    refreshing: false,
    stale: false,
  });
});

test("a refresh of loaded data keeps it on screen and reports refreshing, not loading", () => {
  const loaded = apiDataLoadSucceeded(KEY, ["a"]);
  const view = projectApiData(apiDataLoadStarted(loaded, KEY), KEY);
  assert.deepEqual(view.data, ["a"]);
  assert.equal(view.loading, false);
  assert.equal(view.refreshing, true);
  assert.equal(view.error, null);
});

test("a failed refresh keeps the loaded data and reports the error beside it as stale", () => {
  const loaded = apiDataLoadSucceeded(KEY, ["a"]);
  const refreshing = apiDataLoadStarted(loaded, KEY);
  const view = projectApiData(apiDataLoadFailed(refreshing, KEY, "network down"), KEY);
  assert.deepEqual(view.data, ["a"]);
  assert.equal(view.error, "network down");
  assert.equal(view.stale, true);
  assert.equal(view.loading, false);
  assert.equal(view.refreshing, false);
});

test("a failed first load reports an error without data", () => {
  const view = projectApiData(
    apiDataLoadFailed(initialApiDataSnapshot<string[]>(KEY), KEY, "not found"),
    KEY,
  );
  assert.equal(view.data, null);
  assert.equal(view.error, "not found");
  assert.equal(view.stale, false);
  assert.equal(view.loading, false);
});

test("a successful refresh clears the previous error", () => {
  const failed = apiDataLoadFailed(apiDataLoadSucceeded(KEY, ["a"]), KEY, "boom");
  const view = projectApiData(apiDataLoadSucceeded(KEY, ["b"]), KEY);
  assert.equal(failed.error, "boom");
  assert.deepEqual(view.data, ["b"]);
  assert.equal(view.error, null);
  assert.equal(view.stale, false);
});

test("changing dependencies never shows the previous entity's data", () => {
  const loaded = apiDataLoadSucceeded(KEY, ["run-1 row"]);
  // The render for the new key happens before the new load starts.
  assert.deepEqual(projectApiData(loaded, OTHER_KEY), {
    data: null,
    loading: true,
    error: null,
    refreshing: false,
    stale: false,
  });
  const started = apiDataLoadStarted(loaded, OTHER_KEY);
  assert.equal(started.data, null);
  assert.equal(projectApiData(started, OTHER_KEY).loading, true);
  // A failure for the new key does not resurrect the old key's data.
  const failed = apiDataLoadFailed(loaded, OTHER_KEY, "boom");
  assert.equal(projectApiData(failed, OTHER_KEY).data, null);
  assert.equal(projectApiData(failed, OTHER_KEY).stale, false);
});
