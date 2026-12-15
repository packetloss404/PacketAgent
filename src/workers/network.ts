import type { LookupAddress } from "node:dns";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024;
const REDIRECT_STATUS_MIN = 300;
const REDIRECT_STATUS_MAX = 399;

const BLOCKED_HOSTS = new Set(["localhost", "local", "metadata", "metadata.google.internal"]);

const SAFE_RESPONSE_HEADERS = new Set([
  "cache-control",
  "content-language",
  "content-length",
  "content-type",
  "date",
  "etag",
  "expires",
  "last-modified",
  "request-id",
  "retry-after",
  "vary",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-request-id",
]);

export interface WorkerNetworkRequest {
  readonly url: string;
  readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface WorkerNetworkResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly connectedAddress: string;
}

export interface WorkerNetworkPort {
  request(input: WorkerNetworkRequest): Promise<WorkerNetworkResponse>;
}

export interface WorkerPublicNetworkTarget {
  readonly hostname: string;
  readonly addresses: readonly LookupAddress[];
  readonly pinnedAddress: LookupAddress;
}

export type WorkerNetworkLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export type WorkerNetworkErrorCode =
  | "invalid_url"
  | "blocked_host"
  | "blocked_address"
  | "resolution_failed"
  | "connected_address_mismatch"
  | "redirect_denied"
  | "response_too_large"
  | "request_failed";

export class WorkerNetworkError extends Error {
  readonly code: WorkerNetworkErrorCode;

  constructor(code: WorkerNetworkErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkerNetworkError";
    this.code = code;
  }
}

interface WorkerNetworkConnectInput {
  readonly url: URL;
  readonly method: WorkerNetworkRequest["method"];
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly pinnedAddress: LookupAddress;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
}

type WorkerNetworkConnectResponse = WorkerNetworkResponse;

export interface WorkerNetworkClientDeps {
  readonly lookup: WorkerNetworkLookup;
  readonly connect: (input: WorkerNetworkConnectInput) => Promise<WorkerNetworkConnectResponse>;
}

const defaultDeps: WorkerNetworkClientDeps = {
  lookup: (hostname) => dnsLookup(hostname, { all: true, order: "verbatim" }),
  connect: connectPinned,
};

export function createWorkerNetworkClient(
  deps: WorkerNetworkClientDeps = defaultDeps,
): WorkerNetworkPort {
  return {
    async request(input) {
      const url = validateWorkerNetworkUrl(input.url);
      const target = await resolveWorkerPublicHost(url.hostname, deps.lookup);
      const { pinnedAddress } = target;
      let response: WorkerNetworkConnectResponse;
      try {
        response = await deps.connect({
          url,
          method: input.method,
          headers: input.headers ?? {},
          ...(input.body === undefined ? {} : { body: input.body }),
          pinnedAddress,
          signal: input.signal,
          timeoutMs: boundedPositive(input.timeoutMs, DEFAULT_TIMEOUT_MS, 60_000),
          maxResponseBytes: boundedPositive(
            input.maxResponseBytes,
            DEFAULT_MAX_RESPONSE_BYTES,
            1024 * 1024,
          ),
        });
      } catch (error) {
        if (error instanceof WorkerNetworkError) throw error;
        throw new WorkerNetworkError("request_failed", "Worker network request failed.", {
          cause: error,
        });
      }

      assertPublicAddress(response.connectedAddress);
      if (!addressesEqual(pinnedAddress.address, response.connectedAddress)) {
        throw new WorkerNetworkError(
          "connected_address_mismatch",
          "Worker network connection address did not match its pinned DNS result.",
        );
      }
      if (response.status >= REDIRECT_STATUS_MIN && response.status <= REDIRECT_STATUS_MAX) {
        throw new WorkerNetworkError(
          "redirect_denied",
          "Worker network redirects are denied; grant and call the destination URL directly.",
        );
      }
      return response;
    },
  };
}

export async function resolveWorkerPublicHost(
  hostnameInput: string,
  lookup: WorkerNetworkLookup = defaultDeps.lookup,
): Promise<WorkerPublicNetworkTarget> {
  const hostname = normalizeHostname(hostnameInput);
  if (
    !hostname ||
    BLOCKED_HOSTS.has(hostname) ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new WorkerNetworkError("blocked_host", "Worker network host is blocked.");
  }
  let addresses: readonly LookupAddress[];
  if (isIP(hostname)) {
    addresses = [{ address: hostname, family: isIP(hostname) }];
  } else {
    try {
      addresses = await lookup(hostname);
    } catch (error) {
      throw new WorkerNetworkError("resolution_failed", "Worker network host resolution failed.", {
        cause: error,
      });
    }
  }
  if (addresses.length === 0) {
    throw new WorkerNetworkError(
      "resolution_failed",
      "Worker network host did not resolve to an address.",
    );
  }
  for (const address of addresses) assertPublicAddress(address.address);
  return { hostname, addresses, pinnedAddress: addresses[0] };
}

export function validateWorkerNetworkUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error) {
    throw new WorkerNetworkError("invalid_url", "Worker network URL is invalid.", {
      cause: error,
    });
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new WorkerNetworkError("invalid_url", "Worker network URL must use http or https.");
  }
  if (url.username || url.password) {
    throw new WorkerNetworkError("invalid_url", "Worker network URL credentials are not allowed.");
  }
  const host = normalizeHostname(url.hostname);
  if (!host || BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new WorkerNetworkError("blocked_host", "Worker network host is blocked.");
  }
  if (isIP(host)) assertPublicAddress(host);
  return url;
}

export function assertPublicAddress(address: string): void {
  const normalized = normalizeAddress(address);
  const family = isIP(normalized);
  if (family === 0) {
    throw new WorkerNetworkError(
      "blocked_address",
      "Worker network resolution returned an invalid address.",
    );
  }
  if (BLOCKED_ADDRESSES.check(normalized, family === 4 ? "ipv4" : "ipv6")) {
    throw new WorkerNetworkError(
      "blocked_address",
      "Worker network resolution returned a non-public address.",
    );
  }
  // 64:ff9b::/96 is the NAT64 well-known prefix: a DNS64/NAT64 gateway
  // forwards it to the embedded IPv4 address, which must itself be public.
  if (family === 6 && NAT64_WELL_KNOWN_PREFIX.check(normalized, "ipv6")) {
    const embedded = embeddedIpv4(normalized);
    if (!embedded || BLOCKED_ADDRESSES.check(embedded, "ipv4")) {
      throw new WorkerNetworkError(
        "blocked_address",
        "Worker network resolution returned a non-public address.",
      );
    }
  }
}

/** Last 32 bits of an IPv6 address as dotted IPv4, or null if unparsable. */
function embeddedIpv4(address: string): string | null {
  const groups = ipv6Groups(address);
  if (!groups) return null;
  const high = groups[6]!;
  const low = groups[7]!;
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

function ipv6Groups(address: string): number[] | null {
  let text = address;
  const dotted = text.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const octets = dotted.slice(1, 5).map(Number);
    if (octets.some((octet) => octet > 255)) return null;
    text = `${text.slice(0, -dotted[0].length)}${((octets[0]! << 8) | octets[1]!).toString(16)}:${(
      (octets[2]! << 8) |
      octets[3]!
    ).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string): number[] =>
    part === "" ? [] : part.split(":").map((group) => Number.parseInt(group, 16));
  const head = parse(halves[0]!);
  const tail = halves.length === 2 ? parse(halves[1]!) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...new Array<number>(missing).fill(0), ...tail];
  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff)
    ? groups
    : null;
}

function addressesEqual(expected: string, actual: string): boolean {
  const normalizedExpected = normalizeAddress(expected);
  const normalizedActual = normalizeAddress(actual);
  const family = isIP(normalizedExpected);
  if (family === 0 || family !== isIP(normalizedActual)) return false;
  const exact = new BlockList();
  exact.addAddress(normalizedExpected, family === 4 ? "ipv4" : "ipv6");
  return exact.check(normalizedActual, family === 4 ? "ipv4" : "ipv6");
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
}

function normalizeAddress(address: string): string {
  const withoutZone = address.trim().toLowerCase().split("%", 1)[0];
  const mapped = withoutZone.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  const mappedHex = withoutZone.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (mappedHex) {
    const high = Number.parseInt(mappedHex[1], 16);
    const low = Number.parseInt(mappedHex[2], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  return withoutZone;
}

function boundedPositive(value: number | undefined, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(Math.floor(value), maximum);
}

function connectPinned(input: WorkerNetworkConnectInput): Promise<WorkerNetworkConnectResponse> {
  return new Promise((resolve, reject) => {
    // The socket idle timeout alone lets a peer that drips one byte per
    // interval hold a delivery open indefinitely, so the whole exchange is
    // also bounded by an absolute deadline combined with the caller's signal.
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]);
    let settled = false;
    const finish = (error: Error | null, response?: WorkerNetworkConnectResponse): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(response!);
    };
    if (signal.aborted) {
      finish(abortError(input.signal));
      return;
    }
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(null, [input.pinnedAddress]);
      } else {
        callback(null, input.pinnedAddress.address, input.pinnedAddress.family);
      }
    };
    const options: RequestOptions = {
      protocol: input.url.protocol,
      hostname: normalizeHostname(input.url.hostname),
      port: input.url.port || undefined,
      path: `${input.url.pathname}${input.url.search}`,
      method: input.method,
      headers: { ...input.headers },
      lookup,
      agent: false,
      signal,
    };
    const requestFn = input.url.protocol === "https:" ? httpsRequest : httpRequest;
    const request = requestFn(options, (response) => {
      const connectedAddress = response.socket.remoteAddress;
      if (!connectedAddress) {
        response.destroy();
        finish(
          new WorkerNetworkError(
            "request_failed",
            "Worker network connection did not expose its remote address.",
          ),
        );
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      response.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.byteLength;
        if (bytes > input.maxResponseBytes) {
          response.destroy();
          request.destroy();
          finish(
            new WorkerNetworkError(
              "response_too_large",
              "Worker network response exceeded its byte limit.",
            ),
          );
          return;
        }
        chunks.push(buffer);
      });
      response.on("error", (error) => finish(error));
      response.on("end", () =>
        finish(null, {
          status: response.statusCode ?? 0,
          headers: safeHeaders(response.headers),
          body: Buffer.concat(chunks).toString("utf8"),
          connectedAddress,
        }),
      );
    });
    request.setTimeout(input.timeoutMs, () => {
      request.destroy(new Error("Worker network request timed out."));
    });
    function onAbort(): void {
      const error = abortError(input.signal);
      request.destroy(error);
      finish(error);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    request.on("error", (error) => finish(error));
    if (input.body !== undefined) request.write(input.body);
    request.end();
  });
}

/**
 * Test-only access to the pinned transport. It performs no destination
 * validation; production callers must go through createWorkerNetworkClient.
 */
export const connectPinnedForTests = connectPinned;

function abortError(callerSignal: AbortSignal): WorkerNetworkError {
  return callerSignal.aborted
    ? new WorkerNetworkError("request_failed", "Worker network request was aborted.")
    : new WorkerNetworkError("request_failed", "Worker network request exceeded its deadline.");
}

function safeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!SAFE_RESPONSE_HEADERS.has(name) || value === undefined) continue;
    safe[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  return safe;
}

function createBlockedAddresses(): BlockList {
  const blocked = new BlockList();
  const ipv4Ranges: readonly [string, number][] = [
    ["0.0.0.0", 8],
    ["10.0.0.0", 8],
    ["100.64.0.0", 10],
    ["127.0.0.0", 8],
    ["169.254.0.0", 16],
    ["172.16.0.0", 12],
    ["192.0.0.0", 24],
    ["192.0.2.0", 24],
    ["192.168.0.0", 16],
    ["198.18.0.0", 15],
    ["198.51.100.0", 24],
    ["203.0.113.0", 24],
    ["224.0.0.0", 4],
    ["240.0.0.0", 4],
  ];
  const ipv6Ranges: readonly [string, number][] = [
    ["::", 128],
    ["::1", 128],
    ["::", 96],
    ["64:ff9b:1::", 48],
    ["100::", 64],
    // Teredo tunnels embed (obfuscated) IPv4 endpoints that bypass this list.
    ["2001::", 32],
    ["2001:db8::", 32],
    ["2002::", 16],
    ["fc00::", 7],
    ["fe80::", 10],
    ["ff00::", 8],
  ];
  for (const [network, prefix] of ipv4Ranges) {
    blocked.addSubnet(network, prefix, "ipv4");
  }
  for (const [network, prefix] of ipv6Ranges) {
    blocked.addSubnet(network, prefix, "ipv6");
  }
  return blocked;
}

const BLOCKED_ADDRESSES = createBlockedAddresses();

const NAT64_WELL_KNOWN_PREFIX = (() => {
  const prefix = new BlockList();
  prefix.addSubnet("64:ff9b::", 96, "ipv6");
  return prefix;
})();
