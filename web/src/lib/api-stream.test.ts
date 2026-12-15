import assert from "node:assert/strict";
import test from "node:test";
import { readBuilderEventStream, type BuilderStreamEvent } from "./api.js";

function body(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function sse(event: BuilderStreamEvent, separator = "\n\n") {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}${separator}`;
}

async function read(chunks: string[]) {
  const events: BuilderStreamEvent[] = [];
  let error: Error | null = null;
  try {
    await readBuilderEventStream(body(chunks), (event) => events.push(event));
  } catch (err) {
    error = err as Error;
  }
  return { events, error };
}

test("delivers events split across chunks and stops at done", async () => {
  const stream = sse({ type: "step", text: "plan" }) + sse({ type: "done" });
  const { events, error } = await read([stream.slice(0, 7), stream.slice(7, 40), stream.slice(40)]);
  assert.equal(error, null);
  assert.deepEqual(events, [{ type: "step", text: "plan" }, { type: "done" }]);
});

test("an early EOF without a terminal event rejects", async () => {
  const { events, error } = await read([sse({ type: "step", text: "plan" })]);
  assert.deepEqual(events, [{ type: "step", text: "plan" }]);
  assert.equal(error?.message, "Stream ended unexpectedly");
});

test("an empty body rejects", async () => {
  const { events, error } = await read([]);
  assert.deepEqual(events, []);
  assert.equal(error?.message, "Stream ended unexpectedly");
});

test("a terminal event left in the buffer at EOF is parsed, not dropped", async () => {
  const { events, error } = await read([
    sse({ type: "prose", text: "hi" }),
    sse({ type: "error", error: "provider failed" }, ""),
  ]);
  assert.equal(error, null);
  assert.deepEqual(events, [
    { type: "prose", text: "hi" },
    { type: "error", error: "provider failed" },
  ]);
});

test("a trailing partial event at EOF still rejects as unexpected", async () => {
  const { events, error } = await read([sse({ type: "step", text: "a" }), 'data: {"type":"do']);
  assert.deepEqual(events, [{ type: "step", text: "a" }]);
  assert.equal(error?.message, "Stream ended unexpectedly");
});

test("CRLF-delimited events are parsed", async () => {
  const { events, error } = await read([
    sse({ type: "step", text: "a" }, "\r\n\r\n").replace(/\n(?!\r|$)/g, "\r\n"),
    sse({ type: "done" }),
  ]);
  assert.equal(error, null);
  assert.deepEqual(events, [{ type: "step", text: "a" }, { type: "done" }]);
});

test("events after the terminal event are ignored", async () => {
  const { events, error } = await read([
    sse({ type: "done" }) + sse({ type: "step", text: "late" }),
  ]);
  assert.equal(error, null);
  assert.deepEqual(events, [{ type: "done" }]);
});
