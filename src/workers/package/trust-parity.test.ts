import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  compareManagedPostgresStores,
  managedPostgresStoreStats,
  STORE_COMPARISON_COLLECTIONS,
} from "../../db/cli.js";
import {
  createSeedStore,
  loadSqliteAppData,
  normalizeStore,
  persistSqliteAppData,
} from "../../packetagent-store.js";
import { validateWorkerPersistence } from "../repository.js";
import { createPacketProductTrustService } from "./trust.js";
import { packetProductCredentialRefCeiling } from "./trust-types.js";

const ADMIN = { type: "user", id: "user_alpha" } as const;

test("credential vault-reference ceilings round-trip through JSON, SQLite, and managed-Postgres comparison", async () => {
  assert.ok(
    (STORE_COMPARISON_COLLECTIONS as readonly string[]).includes("packetProductCredentials"),
  );
  const data = createSeedStore();
  let sequence = 0;
  const trust = createPacketProductTrustService({
    loadStore: () => data,
    mutateStore: (mutation) => mutation(data),
    now: () => "2026-12-14T12:00:00.000Z",
    generateSecret: () => "p".repeat(43),
    generateId: (kind) => `${kind}_parity_${++sequence}`,
  });
  const scoped = await trust.issueCredential({
    workspaceId: "alpha",
    product: "PacketBench",
    subjectId: "packetbench:parity-scoped",
    allowedOperations: ["package.validate"],
    allowedCredentialRefs: ["vault:release-api", "vault:deploy/key"],
    createdBy: ADMIN,
  });
  const unscoped = await trust.issueCredential({
    workspaceId: "alpha",
    product: "PacketChat",
    subjectId: "packetchat:parity-unscoped",
    allowedOperations: ["deployment.inspect"],
    createdBy: ADMIN,
  });
  // A record persisted before the ceiling existed carries no field at all.
  const legacyIndex = data.packetProductCredentials.findIndex(
    (record) => record.id === unscoped.credential.id,
  );
  const { allowedCredentialRefs: _ceiling, ...legacy } =
    data.packetProductCredentials[legacyIndex]!;
  data.packetProductCredentials[legacyIndex] = legacy;
  validateWorkerPersistence(data);

  const normalized = normalizeStore(JSON.parse(JSON.stringify(data)));
  assert.deepEqual(normalized.packetProductCredentials, data.packetProductCredentials);

  const directory = mkdtempSync(join(tmpdir(), "packetagent-credential-parity-"));
  try {
    const dbPath = join(directory, "packetagent.sqlite");
    persistSqliteAppData(dbPath, data);
    const loaded = loadSqliteAppData(dbPath);
    assert.ok(loaded);
    validateWorkerPersistence(loaded);
    const byId = (id: string) => loaded.packetProductCredentials.find((record) => record.id === id);
    assert.deepEqual(byId(scoped.credential.id)?.allowedCredentialRefs, [
      "vault:deploy/key",
      "vault:release-api",
    ]);
    const reloadedLegacy = byId(unscoped.credential.id);
    assert.ok(reloadedLegacy);
    assert.equal("allowedCredentialRefs" in reloadedLegacy, false);
    assert.deepEqual(packetProductCredentialRefCeiling(reloadedLegacy), []);

    const stats = managedPostgresStoreStats(loaded);
    assert.equal(stats.collections.packetProductCredentials, 2);
    const comparison = compareManagedPostgresStores(data, loaded);
    assert.equal(comparison.sourceOnly, 0);
    assert.equal(comparison.targetOnly, 0);
    assert.equal(comparison.contentDrift, 0);

    // A ceiling change is detected as content drift by the managed comparison.
    const drifted = structuredClone(loaded);
    const target = drifted.packetProductCredentials.find(
      (record) => record.id === scoped.credential.id,
    )!;
    drifted.packetProductCredentials[drifted.packetProductCredentials.indexOf(target)] = {
      ...target,
      allowedCredentialRefs: ["vault:release-api"],
    };
    assert.equal(compareManagedPostgresStores(data, drifted).contentDrift, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
