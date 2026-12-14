import assert from "node:assert/strict";
import test from "node:test";
import { createRefreshCoalescer } from "./refresh-coalescer.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function settle() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

test("a burst of N refresh requests costs at most two fetches", async () => {
  const fetches: Array<ReturnType<typeof deferred>> = [];
  const coalescer = createRefreshCoalescer(() => {
    const next = deferred();
    fetches.push(next);
    return next.promise;
  });

  for (let i = 0; i < 500; i += 1) coalescer.request();
  await settle();
  assert.equal(fetches.length, 1, "one fetch starts immediately");

  fetches[0]!.resolve();
  await settle();
  assert.equal(fetches.length, 2, "requests during the fetch collapse into one trailing fetch");

  fetches[1]!.resolve();
  await settle();
  assert.equal(fetches.length, 2, "no further fetch without further requests");
});

test("a request after the trailing fetch completes starts a new fetch", async () => {
  let calls = 0;
  const coalescer = createRefreshCoalescer(async () => {
    calls += 1;
  });
  coalescer.request();
  await settle();
  coalescer.request();
  await settle();
  assert.equal(calls, 2);
});

test("a failed fetch does not stop the trailing fetch", async () => {
  let calls = 0;
  const first = deferred();
  const coalescer = createRefreshCoalescer(() => {
    calls += 1;
    return calls === 1
      ? first.promise.then(() => Promise.reject(new Error("boom")))
      : Promise.resolve();
  });
  coalescer.request();
  coalescer.request();
  first.resolve();
  await settle();
  assert.equal(calls, 2);
});

test("dispose drops the trailing fetch and ignores later requests", async () => {
  const first = deferred();
  let calls = 0;
  const coalescer = createRefreshCoalescer(() => {
    calls += 1;
    return first.promise;
  });
  coalescer.request();
  coalescer.request();
  coalescer.dispose();
  first.resolve();
  await settle();
  coalescer.request();
  await settle();
  assert.equal(calls, 1);
});
