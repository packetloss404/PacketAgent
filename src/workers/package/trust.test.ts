import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createSeedStore, type PacketAgentData } from "../../packetagent-store.js";
import { createPacketProductTrustService, PacketProductTrustError } from "./trust.js";
import { sealWorkerPackage, workerPackageDsseEnvelope } from "./validation.js";
import type { WorkerPackage } from "./types.js";
import { validateWorkerPersistence } from "../repository.js";

const FIXTURE_URL = new URL("./fixtures/worker-package-v1.valid.json", import.meta.url);
const TIMESTAMP = "2026-07-28T18:00:00.000Z";
const ADMIN = {
  type: "user",
  id: "user_alpha",
  displayName: "Alpha",
} as const;

test("PacketADE credentials bind bearer authentication to workspace, actor, and operation", async () => {
  const harness = makeHarness();
  const issued = await harness.service.issueCredential({
    workspaceId: "alpha",
    subjectId: "packetade:flight-service",
    displayName: "PacketADE flight service",
    allowedOperations: ["package.validate", "deployment.inspect"],
    createdBy: ADMIN,
  });

  assert.equal(issued.credential.tokenConfigured, true);
  assert.equal("tokenDigest" in issued.credential, false);
  assert.match(issued.token, /^pkade\.credential_1\.[A-Za-z0-9_-]+$/);
  assert.equal(harness.data.packetProductCredentials.length, 1);
  assert.match(harness.data.packetProductCredentials[0]!.tokenDigest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(harness.data).includes(issued.token), false);
  assert.equal(JSON.stringify(harness.data).includes(TEST_SECRET), false);

  const authenticated = await harness.service.authenticate({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    operation: "deployment.inspect",
  });
  assert.deepEqual(authenticated.actor, {
    type: "packet_product",
    id: "packetade:flight-service",
    displayName: "PacketADE flight service",
    product: "PacketADE",
  });
  assert.equal(authenticated.workspaceId, "alpha");

  await assertTrustError(
    () =>
      harness.service.authenticate({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "beta",
        operation: "deployment.inspect",
      }),
    "unauthorized",
  );
  await assertTrustError(
    () =>
      harness.service.authorizeWrite({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        operation: "deployment.pause",
      }),
    "forbidden",
  );
  assert.ok(
    harness.data.activities.some(
      (activity) =>
        activity.event === "packet_product.write_denied" &&
        activity.actor.type === "packet_product" &&
        activity.actor.id === "packetade:flight-service",
    ),
  );

  await harness.service.revokeCredential({
    workspaceId: "alpha",
    credentialId: issued.credential.id,
    revokedBy: ADMIN,
  });
  await assertTrustError(
    () =>
      harness.service.authenticate({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        operation: "deployment.inspect",
      }),
    "unauthorized",
  );
});

test("PacketChat credentials bind pkchat bearer tokens to the PacketChat actor product", async () => {
  const harness = makeHarness();
  const issued = await harness.service.issueCredential({
    workspaceId: "alpha",
    product: "PacketChat",
    subjectId: "packetchat:room-service",
    displayName: "PacketChat room service",
    allowedOperations: ["package.validate", "deployment.inspect"],
    createdBy: ADMIN,
  });

  assert.equal(issued.credential.product, "PacketChat");
  assert.match(issued.token, /^pkchat\.credential_1\.[A-Za-z0-9_-]+$/);

  const authenticated = await harness.service.authenticate({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    operation: "deployment.inspect",
  });
  assert.equal(authenticated.product, "PacketChat");
  assert.deepEqual(authenticated.actor, {
    type: "packet_product",
    id: "packetchat:room-service",
    displayName: "PacketChat room service",
    product: "PacketChat",
  });
  assert.doesNotThrow(() => validateWorkerPersistence(harness.data));
});

test("a product-prefixed token cannot authenticate a credential issued for another product", async () => {
  const harness = makeHarness();
  const packetAde = await harness.service.issueCredential({
    workspaceId: "alpha",
    subjectId: "packetade:flight-service",
    allowedOperations: ["package.validate"],
    createdBy: ADMIN,
  });
  const packetChat = await harness.service.issueCredential({
    workspaceId: "alpha",
    product: "PacketChat",
    subjectId: "packetchat:room-service",
    allowedOperations: ["package.validate"],
    createdBy: ADMIN,
  });

  const chatIdAsAde = packetChat.token.replace(/^pkchat\./, "pkade.");
  await assertTrustError(
    () =>
      harness.service.authenticate({
        authorization: `Bearer ${chatIdAsAde}`,
        workspaceId: "alpha",
        operation: "package.validate",
      }),
    "unauthorized",
  );

  const adeIdAsChat = packetAde.token.replace(/^pkade\./, "pkchat.");
  await assertTrustError(
    () =>
      harness.service.authenticate({
        authorization: `Bearer ${adeIdAsChat}`,
        workspaceId: "alpha",
        operation: "package.validate",
      }),
    "unauthorized",
  );

  await harness.service.authenticate({
    authorization: `Bearer ${packetAde.token}`,
    workspaceId: "alpha",
    operation: "package.validate",
  });
  await harness.service.authenticate({
    authorization: `Bearer ${packetChat.token}`,
    workspaceId: "alpha",
    operation: "package.validate",
  });
});

test("acceptPackage durably records integrity, provenance, local policy, and idempotency", async () => {
  const harness = makeHarness();
  const issued = await issueValidationCredential(harness);
  const workerPackage = asPacketBenchPackage(await readFixture());

  const accepted = await harness.service.acceptPackage({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    workerPackage,
    acceptedCapabilityIds: ["release-read"],
    capabilityGrants: [
      {
        capabilityId: "release-read",
        verbs: ["GET"],
        resources: ["https://releases.example.test/stable"],
        approval: "never",
      },
    ],
  });

  assert.equal(accepted.replayed, false);
  assert.equal(harness.data.workerPackageReceipts.length, 1);
  assert.equal(harness.data.workerDeployments.length, 0);
  assert.equal(accepted.receipt.packageId, "packetbench:flight-42:release-watcher");
  assert.equal(accepted.receipt.packageVersion, 1);
  assert.equal(accepted.receipt.integrity.digestVerified, true);
  assert.equal(accepted.receipt.integrity.verifiedSignatures, 0);
  assert.equal(accepted.receipt.source.flightId, "flight-42");
  assert.equal(accepted.receipt.source.product, "PacketBench");
  assert.equal(accepted.receipt.source.kind, "packetbench");
  assert.equal(accepted.receipt.packageCreatedBy.product, "PacketBench");
  assert.equal(accepted.receipt.authenticatedActor.id, "packetade:flight-service");
  assert.equal(accepted.receipt.authenticatedActor.product, "PacketADE");
  assert.deepEqual(accepted.receipt.capabilityDecision.acceptedCapabilityIds, ["release-read"]);
  assert.deepEqual(accepted.receipt.capabilityDecision.grants[0]!.resources, [
    "https://releases.example.test/stable",
  ]);

  const replay = await harness.service.acceptPackage({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    workerPackage,
    acceptedCapabilityIds: ["release-read"],
    capabilityGrants: [
      {
        capabilityId: "release-read",
        verbs: ["GET"],
        resources: ["https://releases.example.test/stable"],
        approval: "never",
      },
    ],
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.receipt.id, accepted.receipt.id);
  assert.equal(harness.data.workerPackageReceipts.length, 1);

  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        workerPackage,
        acceptedCapabilityIds: [],
      }),
    "idempotency_mismatch",
  );
  assert.equal(JSON.stringify(harness.data).includes(issued.token), false);
  assert.equal(JSON.stringify(harness.data).includes(TEST_SECRET), false);
  assert.ok(
    harness.data.activities.every(
      (activity) =>
        !JSON.stringify(activity).includes(issued.token) &&
        !JSON.stringify(activity).includes(TEST_SECRET),
    ),
  );
  assert.doesNotThrow(() => validateWorkerPersistence(harness.data));

  const withoutCredential = structuredClone(harness.data);
  withoutCredential.packetProductCredentials = [];
  assert.throws(
    () => validateWorkerPersistence(withoutCredential),
    /missing Packet-product credential/i,
  );

  const changedPolicy = structuredClone(harness.data);
  const originalReceipt = changedPolicy.workerPackageReceipts[0]!;
  changedPolicy.workerPackageReceipts[0] = {
    ...originalReceipt,
    capabilityDecision: {
      ...originalReceipt.capabilityDecision,
      compiledPolicy: {
        ...originalReceipt.capabilityDecision.compiledPolicy,
        policyDigest: `sha256:${"0".repeat(64)}`,
      },
    },
  };
  assert.throws(
    () => validateWorkerPersistence(changedPolicy),
    /compiled policy digest is invalid/i,
  );
});

test("local policy cannot broaden the package capability upper bound", async () => {
  const harness = makeHarness();
  const issued = await issueValidationCredential(harness);
  const workerPackage = await readFixture();

  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        workerPackage,
        acceptedCapabilityIds: ["release-read"],
        capabilityGrants: [
          {
            capabilityId: "release-read",
            verbs: ["POST"],
            resources: ["https://releases.example.test/*"],
            approval: "never",
          },
        ],
      }),
    "capability_rejected",
  );
  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        workerPackage,
        acceptedCapabilityIds: ["not-in-package"],
      }),
    "capability_rejected",
  );
  assert.equal(harness.data.workerPackageReceipts.length, 0);
  assert.equal(
    harness.data.activities.filter((activity) => activity.event === "worker_package.rejected")
      .length,
    2,
  );
});

test("required package signatures are enforced by the credential trust policy", async () => {
  const harness = makeHarness({ signatureVerifier: () => true });
  const issued = await issueValidationCredential(harness, true);
  const unsigned = await readFixture();

  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        workerPackage: unsigned,
        acceptedCapabilityIds: ["release-read"],
      }),
    "invalid_package",
  );

  const signed: WorkerPackage = {
    ...unsigned,
    integrity: {
      ...unsigned.integrity,
      dsseEnvelope: workerPackageDsseEnvelope(unsigned, [
        {
          keyid: "packetade:test-key",
          sig: Buffer.from("fixture-signature").toString("base64"),
        },
      ]),
    },
  };
  const accepted = await harness.service.acceptPackage({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    workerPackage: signed,
    acceptedCapabilityIds: ["release-read"],
  });
  assert.equal(accepted.receipt.integrity.signatureRequired, true);
  assert.equal(accepted.receipt.integrity.verifiedSignatures, 1);
});

test("authorized writes use durable per-credential rate buckets and audit rejections", async () => {
  const harness = makeHarness({ maxAttempts: 1 });
  const issued = await issueValidationCredential(harness);
  const input = {
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    operation: "package.validate" as const,
  };

  await harness.service.authorizeWrite(input);
  const error = await assertTrustError(() => harness.service.authorizeWrite(input), "rate_limited");
  assert.equal(error.status, 429);
  assert.equal(error.options.retryAt, "2026-07-28T18:01:00.000Z");
  assert.equal(harness.data.rateLimits?.[0]?.count, 2);
  assert.ok(
    harness.data.activities.some(
      (activity) => activity.event === "packet_product.write_rate_limited",
    ),
  );
});

test("Packet-product credentials may only bind vault references inside their operator ceiling", async () => {
  const harness = makeHarness();
  const unrestricted = await harness.service.issueCredential({
    workspaceId: "alpha",
    subjectId: "packetade:no-ceiling",
    allowedOperations: ["package.validate"],
    createdBy: ADMIN,
  });
  assert.deepEqual(unrestricted.credential.allowedCredentialRefs, []);
  const fixture = await readFixture();

  const rejected = await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${unrestricted.token}`,
        workspaceId: "alpha",
        workerPackage: fixture,
        acceptedCapabilityIds: ["release-read"],
      }),
    "credential_ref_rejected",
  );
  assert.equal(rejected.status, 403);
  assert.deepEqual(
    rejected.options.issues?.map((issue) => [issue.path, issue.code]),
    [["$.worker.content.credentialRefs[0]", "package.credential_ref.not_allowed"]],
  );
  assert.equal(harness.data.workerPackageReceipts.length, 0);
  assert.ok(
    harness.data.activities.some(
      (activity) =>
        activity.event === "worker_package.rejected" &&
        activity.data.reason === "credential_ref_ceiling",
    ),
  );

  // Packages that bind no vault references keep working without a ceiling.
  const withoutRefs = reseal(fixture, (subject) => ({
    ...subject,
    idempotencyKey: `${subject.idempotencyKey}:no-refs`,
    packageVersion: 2,
    worker: { ...subject.worker, content: { ...subject.worker.content, credentialRefs: [] } },
  }));
  const accepted = await harness.service.acceptPackage({
    authorization: `Bearer ${unrestricted.token}`,
    workspaceId: "alpha",
    workerPackage: withoutRefs,
    acceptedCapabilityIds: ["release-read"],
  });
  assert.equal(accepted.replayed, false);

  // Legacy records persisted before the ceiling existed load and resolve to none.
  const legacyIndex = harness.data.packetProductCredentials.findIndex(
    (record) => record.id === unrestricted.credential.id,
  );
  const { allowedCredentialRefs: _ceiling, ...legacy } =
    harness.data.packetProductCredentials[legacyIndex]!;
  harness.data.packetProductCredentials[legacyIndex] = legacy;
  assert.doesNotThrow(() => validateWorkerPersistence(harness.data));
  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${unrestricted.token}`,
        workspaceId: "alpha",
        workerPackage: fixture,
        acceptedCapabilityIds: ["release-read"],
      }),
    "credential_ref_rejected",
  );

  const otherCeiling = await harness.service.issueCredential({
    workspaceId: "alpha",
    subjectId: "packetade:other-ceiling",
    allowedOperations: ["package.validate"],
    allowedCredentialRefs: ["vault:other-api"],
    createdBy: ADMIN,
  });
  await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${otherCeiling.token}`,
        workspaceId: "alpha",
        workerPackage: fixture,
        acceptedCapabilityIds: ["release-read"],
      }),
    "credential_ref_rejected",
  );

  const allowed = await issueValidationCredential(harness);
  assert.deepEqual(allowed.credential.allowedCredentialRefs, ["vault:release-api"]);
  const receipt = await harness.service.acceptPackage({
    authorization: `Bearer ${allowed.token}`,
    workspaceId: "alpha",
    workerPackage: fixture,
    acceptedCapabilityIds: ["release-read"],
  });
  assert.equal(receipt.replayed, false);

  for (const allowedCredentialRefs of [["sk-live-secret"], ["vault:a", "vault:a"]]) {
    await assertTrustError(
      () =>
        harness.service.issueCredential({
          workspaceId: "alpha",
          subjectId: "packetade:bad-ceiling",
          allowedOperations: ["package.validate"],
          allowedCredentialRefs,
          createdBy: ADMIN,
        }),
      "invalid_input",
    );
  }
});

test("package provenance and signing keys must match the authenticated Packet product", async () => {
  const harness = makeHarness({ signatureVerifier: () => true });
  const chat = await harness.service.issueCredential({
    workspaceId: "alpha",
    product: "PacketChat",
    subjectId: "packetchat:room-service",
    allowedOperations: ["package.validate"],
    allowedCredentialRefs: ["vault:release-api"],
    createdBy: ADMIN,
  });
  const benchPackage = asPacketBenchPackage(await readFixture());
  const sourceMismatch = await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${chat.token}`,
        workspaceId: "alpha",
        workerPackage: benchPackage,
        acceptedCapabilityIds: ["release-read"],
      }),
    "provenance_rejected",
  );
  assert.equal(sourceMismatch.status, 403);
  assert.deepEqual(sourceMismatch.options.issues?.map((issue) => issue.code).sort(), [
    "package.created_by.product_mismatch",
    "package.source.product_mismatch",
  ]);

  const chatSourceBenchAuthor = reseal(benchPackage, (subject) => ({
    ...subject,
    source: { ...subject.source, product: "PacketChat", kind: "packetchat" },
  }));
  const authorMismatch = await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${chat.token}`,
        workspaceId: "alpha",
        workerPackage: chatSourceBenchAuthor,
        acceptedCapabilityIds: ["release-read"],
      }),
    "provenance_rejected",
  );
  assert.deepEqual(
    authorMismatch.options.issues?.map((issue) => issue.path),
    ["$.createdBy.product"],
  );
  assert.equal(harness.data.workerPackageReceipts.length, 0);

  // PacketADE and PacketBench are one legacy family.
  const ade = await issueValidationCredential(harness);
  const accepted = await harness.service.acceptPackage({
    authorization: `Bearer ${ade.token}`,
    workspaceId: "alpha",
    workerPackage: benchPackage,
    acceptedCapabilityIds: ["release-read"],
  });
  assert.equal(accepted.receipt.source.product, "PacketBench");
});

test("signature verification receives the authenticated product and counts distinct signers", async () => {
  const seenProducts: unknown[] = [];
  const harness = makeHarness({
    signatureVerifier: (input) => {
      seenProducts.push(input.product);
      return true;
    },
  });
  const issued = await issueValidationCredential(harness, true);
  const unsigned = await readFixture();
  const raw = Buffer.alloc(64, 0xfb);
  const reencoded: WorkerPackage = {
    ...unsigned,
    integrity: {
      ...unsigned.integrity,
      dsseEnvelope: workerPackageDsseEnvelope(unsigned, [
        { keyid: "packetade:test-key", sig: raw.toString("base64") },
        { keyid: "packetade:test-key", sig: raw.toString("base64url") },
      ]),
    },
  };
  const duplicate = await assertTrustError(
    () =>
      harness.service.acceptPackage({
        authorization: `Bearer ${issued.token}`,
        workspaceId: "alpha",
        workerPackage: reencoded,
        acceptedCapabilityIds: ["release-read"],
      }),
    "invalid_package",
  );
  assert.ok(
    duplicate.options.issues?.some((issue) => issue.code === "package.signature.duplicate"),
  );

  // Distinct signature bytes under one key still count as one verified signer.
  seenProducts.length = 0;
  const signed: WorkerPackage = {
    ...unsigned,
    integrity: {
      ...unsigned.integrity,
      dsseEnvelope: workerPackageDsseEnvelope(unsigned, [
        { keyid: "packetade:test-key", sig: Buffer.alloc(64, 1).toString("base64") },
        { keyid: "packetade:test-key", sig: Buffer.alloc(64, 2).toString("base64") },
        { keyid: "packetade:test-key", sig: Buffer.alloc(64, 3).toString("base64url") },
      ]),
    },
  };
  const accepted = await harness.service.acceptPackage({
    authorization: `Bearer ${issued.token}`,
    workspaceId: "alpha",
    workerPackage: signed,
    acceptedCapabilityIds: ["release-read"],
  });
  assert.equal(accepted.receipt.integrity.verifiedSignatures, 1);
  assert.deepEqual(seenProducts, ["PacketADE", "PacketADE", "PacketADE"]);
});

const TEST_SECRET = "a".repeat(43);

function makeHarness(
  options: {
    readonly maxAttempts?: number;
    readonly signatureVerifier?: (input: { readonly product?: string }) => boolean;
  } = {},
) {
  const data = createSeedStore();
  let credentialSequence = 0;
  let receiptSequence = 0;
  let activitySequence = 0;
  const service = createPacketProductTrustService({
    loadStore: () => data,
    mutateStore: (mutation) => mutation(data),
    now: () => TIMESTAMP,
    generateSecret: () => TEST_SECRET,
    generateId: (kind) => {
      if (kind === "credential") return `credential_${++credentialSequence}`;
      if (kind === "receipt") return `receipt_${++receiptSequence}`;
      return `activity_trust_${++activitySequence}`;
    },
    verifySignature: options.signatureVerifier,
    writeRateLimit:
      options.maxAttempts === undefined
        ? undefined
        : { maxAttempts: options.maxAttempts, windowMs: 60_000, maxBuckets: 10 },
  });
  return { data, service };
}

async function issueValidationCredential(
  harness: ReturnType<typeof makeHarness>,
  requirePackageSignature = false,
) {
  return harness.service.issueCredential({
    workspaceId: "alpha",
    subjectId: "packetade:flight-service",
    allowedOperations: ["package.validate"],
    allowedCredentialRefs: ["vault:release-api"],
    requirePackageSignature,
    createdBy: ADMIN,
  });
}

async function readFixture(): Promise<WorkerPackage> {
  return JSON.parse(await readFile(FIXTURE_URL, "utf8")) as WorkerPackage;
}

function reseal(
  workerPackage: WorkerPackage,
  change: (subject: Omit<WorkerPackage, "integrity">) => Omit<WorkerPackage, "integrity">,
): WorkerPackage {
  const { integrity: _integrity, ...subject } = workerPackage;
  return sealWorkerPackage(change(subject));
}

function asPacketBenchPackage(legacy: WorkerPackage): WorkerPackage {
  const { integrity: _integrity, ...subject } = legacy;
  return sealWorkerPackage({
    ...subject,
    packageId: legacy.packageId.replace(/^packetade:/, "packetbench:"),
    idempotencyKey: legacy.idempotencyKey.replace(/^packetade:/, "packetbench:"),
    createdBy: {
      ...legacy.createdBy,
      id: legacy.createdBy.id.replace(/^packetade:/, "packetbench:"),
      product: "PacketBench",
    },
    source: {
      ...legacy.source,
      product: "PacketBench",
      kind: "packetbench",
    },
  });
}

async function assertTrustError(
  action: () => Promise<unknown>,
  code: PacketProductTrustError["code"],
): Promise<PacketProductTrustError> {
  try {
    await action();
    assert.fail(`Expected PacketProductTrustError ${code}.`);
  } catch (error) {
    assert.ok(error instanceof PacketProductTrustError);
    assert.equal(error.code, code);
    return error;
  }
}
