import assert from "node:assert/strict";
import test from "node:test";
import {
  archiveAgentCopy,
  deleteSecretCopy,
  removeMemberCopy,
  removeWebhookCopy,
  revokeApiKeyCopy,
  revokeInvitationCopy,
  revokeShareCopy,
  rotateWebhookCopy,
} from "./confirm-copy";
import {
  filterPaletteCommands,
  groupPaletteCommands,
  nextPaletteIndex,
  PALETTE_GROUP_ORDER,
  type PaletteGroup,
} from "./command-palette-model";
import { parseOperationsOverall, systemStatusPresentation } from "./system-status";
import { workerRunsBlockingError, workerRunsEmptyKind } from "./worker-runs-empty";
import { agentWebhookUrl } from "./webhook-url";
import { DRAWER_BREAKPOINT_PX, DRAWER_MEDIA_QUERY } from "./use-media-query";

test("destructive confirmations name their target and state the consequence", () => {
  const cases = [
    [archiveAgentCopy("Digest bot"), "Digest bot", /cannot be restored/],
    [rotateWebhookCopy("Digest bot"), "Digest bot", /stops working immediately/],
    [removeWebhookCopy("Digest bot"), "Digest bot", /stops accepting requests/],
    [deleteSecretCopy("STRIPE_KEY"), "STRIPE_KEY", /cannot be undone/],
    [revokeApiKeyCopy("Default", "openai"), "Default", /openai/],
    [removeMemberCopy("Ada", "ada@example.test"), "Ada", /ada@example\.test loses access/],
    [revokeInvitationCopy("bo@example.test"), "bo@example.test", /stops working/],
    [revokeShareCopy("read", "shr_ab…cd"), "shr_ab…cd", /read link loses access/],
  ] as const;
  for (const [copy, target, consequence] of cases) {
    assert.ok(copy.title.includes(target), `${copy.title} names ${target}`);
    assert.match(copy.description, consequence);
    assert.ok(copy.confirmLabel.length > 0);
    assert.notEqual(copy.confirmLabel, "Confirm");
  }
});

test("palette keyboard order follows the grouped visual order", () => {
  // Flat source order interleaves groups the way CommandPalette builds them.
  const commands: Array<{ id: string; group: PaletteGroup; label: string; keywords: string }> = [
    { id: "b1", group: "Build", label: "Open Builder", keywords: "builder" },
    { id: "p1", group: "Projects", label: "Projects", keywords: "projects" },
    { id: "r1", group: "Runs", label: "Runs", keywords: "runs" },
    { id: "s1", group: "Settings", label: "Settings", keywords: "settings" },
    { id: "p2", group: "Projects", label: "Digest bot", keywords: "agent digest" },
    { id: "r2", group: "Runs", label: "Run Digest bot", keywords: "run agent digest" },
    { id: "a1", group: "Advanced", label: "Secrets vault", keywords: "secrets" },
  ];
  const { groups, ordered } = groupPaletteCommands(commands);
  assert.deepEqual(
    groups.map((g) => g.group),
    [...PALETTE_GROUP_ORDER],
  );
  assert.deepEqual(
    ordered.map((c) => c.id),
    ["b1", "p1", "p2", "r1", "r2", "s1", "a1"],
  );
  assert.deepEqual(
    groups.flatMap((g) => g.commands.map((c) => c.id)),
    ordered.map((c) => c.id),
  );

  const filtered = groupPaletteCommands(filterPaletteCommands(commands, "digest"));
  assert.deepEqual(
    filtered.ordered.map((c) => c.id),
    ["p2", "r2"],
  );
  assert.deepEqual(
    filtered.groups.map((g) => g.group),
    ["Projects", "Runs"],
  );
  assert.equal(filterPaletteCommands(commands, "  ").length, commands.length);
});

test("palette arrow navigation wraps and clamps safely", () => {
  assert.equal(nextPaletteIndex(0, "ArrowDown", 3), 1);
  assert.equal(nextPaletteIndex(2, "ArrowDown", 3), 0);
  assert.equal(nextPaletteIndex(0, "ArrowUp", 3), 2);
  assert.equal(nextPaletteIndex(1, "Home", 3), 0);
  assert.equal(nextPaletteIndex(0, "End", 3), 2);
  assert.equal(nextPaletteIndex(4, "ArrowDown", 0), 0);
});

test("system status indicator never claims healthy without a health read", () => {
  const base = { available: true, loading: false, error: null };
  assert.deepEqual(systemStatusPresentation({ ...base, overall: "ok" }), {
    tone: "good",
    label: "healthy",
  });
  assert.equal(systemStatusPresentation({ ...base, overall: "degraded" }).tone, "warn");
  assert.equal(systemStatusPresentation({ ...base, overall: "down" }).tone, "danger");
  assert.deepEqual(systemStatusPresentation({ ...base, overall: null, loading: true }), {
    tone: "unknown",
    label: "checking",
  });
  assert.deepEqual(systemStatusPresentation({ ...base, overall: "ok", error: "403 Forbidden" }), {
    tone: "unknown",
    label: "unavailable",
  });
  assert.equal(parseOperationsOverall({ overall: "degraded" }), "degraded");
  assert.equal(parseOperationsOverall({ overall: "green" }), null);
  assert.equal(parseOperationsOverall(null), null);
});

test("Worker runs empty state distinguishes first run from filtered views", () => {
  assert.equal(workerRunsEmptyKind({ status: "all", search: "" }), "first-run");
  assert.equal(workerRunsEmptyKind({ status: "all", search: "", totalRuns: 0 }), "first-run");
  assert.equal(workerRunsEmptyKind({ status: "failed", search: "" }), "filtered");
  assert.equal(workerRunsEmptyKind({ status: "all", search: "digest" }), "filtered");
  assert.equal(workerRunsEmptyKind({ status: "all", search: "", totalRuns: 4 }), "filtered");
});

test("a failed refresh keeps loaded Worker runs and reports a stale warning", () => {
  assert.deepEqual(
    workerRunsBlockingError({ hasRuns: false, listError: "boom", healthError: null }),
    { blocking: "boom", stale: null },
  );
  assert.deepEqual(
    workerRunsBlockingError({ hasRuns: true, listError: "boom", healthError: null }),
    { blocking: null, stale: "boom" },
  );
  assert.deepEqual(
    workerRunsBlockingError({ hasRuns: true, listError: null, healthError: "health down" }),
    { blocking: null, stale: "health down" },
  );
  assert.deepEqual(workerRunsBlockingError({ hasRuns: true, listError: null, healthError: null }), {
    blocking: null,
    stale: null,
  });
});

test("rotated webhook URL targets the public trigger route", () => {
  assert.equal(
    agentWebhookUrl("https://agent.example.test", "whk_abc"),
    "https://agent.example.test/api/public/webhooks/agents/whk_abc",
  );
  assert.equal(DRAWER_MEDIA_QUERY, `(max-width: ${DRAWER_BREAKPOINT_PX - 1}px)`);
});
