import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  assertPublicAddress,
  connectPinnedForTests,
  createWorkerNetworkClient,
  validateWorkerNetworkUrl,
  WorkerNetworkError,
} from "./network.js";

const signal = new AbortController().signal;

test("Worker network URL and address validation rejects local and special destinations", () => {
  for (const url of [
    "file:///etc/passwd",
    "http://user:password@example.com/",
    "http://localhost/",
    "http://service.local/",
    "http://127.0.0.1/",
    "http://2130706433/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
  ]) {
    assert.throws(
      () => validateWorkerNetworkUrl(url),
      (error: unknown) => error instanceof WorkerNetworkError,
      url,
    );
  }

  for (const address of [
    "0.0.0.0",
    "10.0.0.1",
    "100.64.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "198.18.0.1",
    "224.0.0.1",
    "::",
    "::1",
    "fc00::1",
    "fe80::1",
    "ff00::1",
    "2001:db8::1",
  ]) {
    assert.throws(
      () => assertPublicAddress(address),
      (error: unknown) => error instanceof WorkerNetworkError && error.code === "blocked_address",
      address,
    );
  }

  assert.doesNotThrow(() => assertPublicAddress("93.184.216.34"));
  assert.doesNotThrow(() => assertPublicAddress("2606:2800:220:1:248:1893:25c8:1946"));
});

test("Worker network rejects a hostname when any A or AAAA result is non-public", async () => {
  let connected = false;
  const client = createWorkerNetworkClient({
    lookup: async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "127.0.0.1", family: 4 },
    ],
    connect: async () => {
      connected = true;
      throw new Error("must not connect");
    },
  });

  await assert.rejects(
    client.request({
      url: "https://example.com/",
      method: "GET",
      signal,
    }),
    (error: unknown) => error instanceof WorkerNetworkError && error.code === "blocked_address",
  );
  assert.equal(connected, false);
});

test("Worker network pins the chosen address and rejects DNS rebinding at connect time", async () => {
  const client = createWorkerNetworkClient({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: async (input) => ({
      status: 200,
      headers: { "content-type": "text/plain" },
      body: "unexpected",
      connectedAddress:
        input.pinnedAddress.address === "93.184.216.34"
          ? "93.184.216.35"
          : input.pinnedAddress.address,
    }),
  });

  await assert.rejects(
    client.request({
      url: "https://example.com/",
      method: "GET",
      signal,
    }),
    (error: unknown) =>
      error instanceof WorkerNetworkError && error.code === "connected_address_mismatch",
  );
});

test("Worker network denies redirects and returns a bounded direct response", async () => {
  let status = 302;
  const client = createWorkerNetworkClient({
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: async (input) => ({
      status,
      headers: {
        "content-type": "application/json",
        location: "http://127.0.0.1/",
      },
      body: status === 200 ? '{"ok":true}' : "",
      connectedAddress: input.pinnedAddress.address,
    }),
  });

  await assert.rejects(
    client.request({
      url: "https://example.com/",
      method: "GET",
      signal,
    }),
    (error: unknown) => error instanceof WorkerNetworkError && error.code === "redirect_denied",
  );

  status = 200;
  const response = await client.request({
    url: "https://example.com/",
    method: "GET",
    signal,
  });
  assert.equal(response.status, 200);
  assert.equal(response.connectedAddress, "93.184.216.34");
  assert.equal(response.body, '{"ok":true}');
});

test("Worker network accepts a public IPv6 literal without invoking DNS", async () => {
  let lookedUp = false;
  const address = "2606:2800:220:1:248:1893:25c8:1946";
  const client = createWorkerNetworkClient({
    lookup: async () => {
      lookedUp = true;
      return [];
    },
    connect: async (input) => ({
      status: 204,
      headers: {},
      body: "",
      connectedAddress: input.pinnedAddress.address,
    }),
  });
  const response = await client.request({
    url: `https://[${address}]/`,
    method: "GET",
    signal,
  });
  assert.equal(response.status, 204);
  assert.equal(lookedUp, false);
});

test("Worker network blocks Teredo and NAT64 prefixes that embed non-public IPv4", () => {
  for (const address of [
    "2001::1",
    "2001:0:4136:e378:8000:63bf:3fff:fdd2",
    "64:ff9b::7f00:1",
    "64:ff9b::127.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::10.0.0.1",
    "64:ff9b:0:0:0:0:c0a8:101",
  ]) {
    assert.throws(
      () => assertPublicAddress(address),
      (error: unknown) => error instanceof WorkerNetworkError && error.code === "blocked_address",
      address,
    );
  }
  // NAT64 to a public IPv4 destination stays reachable from DNS64 networks.
  assert.doesNotThrow(() => assertPublicAddress("64:ff9b::5db8:d822"));
  assert.doesNotThrow(() => assertPublicAddress("64:ff9b::93.184.216.34"));
});

test("Worker pinned transport enforces an absolute deadline against slow-drip responses", async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    const timer = setInterval(() => response.write("."), 20);
    response.on("close", () => clearInterval(timer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const started = Date.now();
    await assert.rejects(
      connectPinnedForTests({
        url: new URL(`http://drip.example.test:${port}/`),
        method: "GET",
        headers: {},
        pinnedAddress: { address: "127.0.0.1", family: 4 },
        signal: new AbortController().signal,
        timeoutMs: 250,
        maxResponseBytes: 1024 * 1024,
      }),
      (error: unknown) =>
        error instanceof WorkerNetworkError &&
        error.code === "request_failed" &&
        /deadline/.test(error.message),
    );
    assert.ok(Date.now() - started < 5_000);

    const caller = new AbortController();
    const pending = connectPinnedForTests({
      url: new URL(`http://drip.example.test:${port}/`),
      method: "GET",
      headers: {},
      pinnedAddress: { address: "127.0.0.1", family: 4 },
      signal: caller.signal,
      timeoutMs: 10_000,
      maxResponseBytes: 1024 * 1024,
    });
    setTimeout(() => caller.abort(), 50);
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof WorkerNetworkError && /aborted/.test(error.message),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
