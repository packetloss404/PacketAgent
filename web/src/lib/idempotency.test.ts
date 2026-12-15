import assert from "node:assert/strict";
import test from "node:test";
import { idempotencyKey } from "./idempotency.js";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("uses crypto.randomUUID when the context provides it", () => {
  const key = idempotencyKey({
    randomUUID: () => "11111111-2222-4333-8444-555555555555",
    getRandomValues: () => {
      throw new Error("must not be called");
    },
  });
  assert.equal(key, "11111111-2222-4333-8444-555555555555");
});

test("falls back to getRandomValues on insecure (plain HTTP) origins", () => {
  const insecure = {
    getRandomValues: <T extends ArrayBufferView | null>(array: T): T =>
      globalThis.crypto.getRandomValues(array as Uint8Array) as unknown as T,
  };
  const keys = new Set<string>();
  for (let i = 0; i < 50; i += 1) {
    const key = idempotencyKey(insecure as Pick<Crypto, "getRandomValues">);
    assert.match(key, UUID_V4);
    keys.add(key);
  }
  assert.equal(keys.size, 50);
});

test("sets the version and variant bits even for all-ones random bytes", () => {
  const key = idempotencyKey({
    getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
      (array as unknown as Uint8Array).fill(0xff);
      return array;
    },
  });
  assert.equal(key, "ffffffff-ffff-4fff-bfff-ffffffffffff");
});

test("fails clearly without any random source", () => {
  assert.throws(() => idempotencyKey({} as Pick<Crypto, "getRandomValues">), /random source/);
});
