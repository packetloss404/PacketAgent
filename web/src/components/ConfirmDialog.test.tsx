import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ConfirmDialog } from "./ConfirmDialog.js";

test("confirm dialog labels itself, describes the consequence, and puts Cancel first", () => {
  const markup = renderToStaticMarkup(
    <ConfirmDialog
      open
      title="Revoke deployment orders-v3?"
      description="Revoking is permanent."
      confirmLabel="Revoke"
      onConfirm={() => undefined}
      onCancel={() => undefined}
    />,
  );
  assert.match(markup, /<dialog[^>]*aria-labelledby="([^"]+)"/);
  const labelledBy = /aria-labelledby="([^"]+)"/.exec(markup)?.[1];
  const describedBy = /aria-describedby="([^"]+)"/.exec(markup)?.[1];
  assert.ok(labelledBy && markup.includes(`id="${labelledBy}"`));
  assert.ok(describedBy && markup.includes(`id="${describedBy}"`));
  assert.ok(markup.indexOf(">Cancel<") < markup.indexOf(">Revoke<"));
  assert.match(markup, /class="btn btn-danger"/);
});

test("confirm dialog disables both actions while busy and omits an empty description", () => {
  const markup = renderToStaticMarkup(
    <ConfirmDialog
      open
      busy
      tone="default"
      title="Rotate webhook token?"
      onConfirm={() => undefined}
      onCancel={() => undefined}
    />,
  );
  assert.equal((markup.match(/disabled=""/g) ?? []).length, 2);
  assert.doesNotMatch(markup, /aria-describedby/);
  assert.match(markup, /Working…/);
  assert.match(markup, /class="btn btn-primary"/);
});
