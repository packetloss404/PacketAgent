type CryptoLike = Pick<Crypto, "getRandomValues"> & { randomUUID?: () => string };

/**
 * Returns a random RFC 4122 version 4 UUID for an `Idempotency-Key` header.
 *
 * `crypto.randomUUID()` exists only in secure contexts, so it is undefined
 * when the workbench is opened over plain HTTP on a LAN address. In that case
 * the UUID is built from `crypto.getRandomValues()`, which every supported
 * browser exposes in insecure contexts too.
 */
export function idempotencyKey(source: CryptoLike | undefined = globalThis.crypto): string {
  if (typeof source?.randomUUID === "function") return source.randomUUID();
  if (typeof source?.getRandomValues !== "function") {
    throw new Error("A cryptographic random source is required to create an idempotency key.");
  }
  const bytes = source.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
