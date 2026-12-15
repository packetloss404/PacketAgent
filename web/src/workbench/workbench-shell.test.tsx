import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { ReactNode } from "react";
import type { Session } from "@/lib/types";
import { Sidebar, SIDEBAR_ID, Topbar } from "./Shell";
import { CommandPaletteDialog } from "./CommandPalette";
import { CommandPaletteContext } from "./command-palette-state";
import { SystemStatusContext, type SystemStatusValue } from "./system-status";
import { WorkbenchProvider } from "./WorkbenchContext";
import { WebhookUrlReveal } from "./views/webhooks";
import { ViewLoading } from "./Workbench";

const session = {
  user: { id: "u1", displayName: "Ada Lovelace", email: "ada@example.test" },
  workspace: { id: "w1", name: "Ops", role: "admin" },
} as unknown as Session;

const palette = { open: () => {}, close: () => {}, toggle: () => {}, isOpen: false };

function Harness({ children, status }: { children: ReactNode; status?: SystemStatusValue }) {
  const tree = (
    <MemoryRouter initialEntries={["/runs"]}>
      <WorkbenchProvider session={session} signOut={async () => {}}>
        <CommandPaletteContext.Provider value={palette}>{children}</CommandPaletteContext.Provider>
      </WorkbenchProvider>
    </MemoryRouter>
  );
  return status ? (
    <SystemStatusContext.Provider value={status}>{tree}</SystemStatusContext.Provider>
  ) : (
    tree
  );
}

test("closed drawer sidebar is inert; the open drawer offers a close button", () => {
  const closed = renderToStaticMarkup(
    <Harness>
      <Sidebar drawer drawerOpen={false} />
    </Harness>,
  );
  assert.match(closed, new RegExp(`<aside id="${SIDEBAR_ID}" class="sidebar"[^>]*inert=""`));
  const open = renderToStaticMarkup(
    <Harness>
      <Sidebar drawer drawerOpen />
    </Harness>,
  );
  assert.match(open, /class="sidebar open"/);
  assert.doesNotMatch(open, /inert=""/);
  assert.match(open, /aria-label="Close navigation"/);

  const desktop = renderToStaticMarkup(
    <Harness>
      <Sidebar />
    </Harness>,
  );
  assert.doesNotMatch(desktop, /inert=""/);
  assert.doesNotMatch(desktop, /Close navigation/);
});

test("sign-out is an explicit labelled button and the workspace card has no dead chevron", () => {
  const markup = renderToStaticMarkup(
    <Harness>
      <Sidebar />
    </Harness>,
  );
  assert.match(markup, /<button[^>]*>Sign out<\/button>/);
  assert.doesNotMatch(markup, /ws-chev/);
  assert.doesNotMatch(markup, /<button[^>]*class="sidebar-foot"/);
});

test("system status reflects the health read and is hidden without access", () => {
  const hidden = renderToStaticMarkup(
    <Harness>
      <Topbar crumbs={["__WS__", "Runs"]} />
    </Harness>,
  );
  assert.doesNotMatch(hidden, /System status/);
  assert.match(hidden, /aria-current="page"[^>]*>Runs</);

  const degraded = renderToStaticMarkup(
    <Harness status={{ available: true, overall: "degraded", loading: false, error: null }}>
      <Topbar crumbs={["__WS__", "Runs"]} />
    </Harness>,
  );
  assert.match(degraded, /aria-label="System status: degraded"/);
  assert.match(degraded, /data-tone="warn"/);
});

test("command palette exposes dialog, combobox, listbox, and active option semantics", () => {
  const markup = renderToStaticMarkup(
    <Harness>
      <CommandPaletteDialog onClose={() => {}} />
    </Harness>,
  );
  assert.match(markup, /<dialog[^>]*aria-label="Command palette"[^>]*aria-modal="true"/);
  assert.match(markup, /role="combobox"/);
  assert.match(markup, /aria-label="Search commands"/);
  const controls = /aria-controls="([^"]+)"/.exec(markup)?.[1];
  assert.ok(controls && markup.includes(`id="${controls}" role="listbox"`));
  const active = /aria-activedescendant="([^"]+)"/.exec(markup)?.[1];
  assert.ok(active);
  assert.match(markup, new RegExp(`id="${active}" role="option" aria-selected="true"`));
  // The first option in DOM order is the active one: keyboard order = visual order.
  const firstOption = /role="option" aria-selected="(true|false)"/.exec(markup)?.[1];
  assert.equal(firstOption, "true");
  assert.match(markup, /placeholder="Search commands, agents, settings…"/);
});

test("rotated webhook URL is revealed once with a copy action", () => {
  const markup = renderToStaticMarkup(
    <WebhookUrlReveal
      url="https://agent.example.test/api/public/webhooks/agents/whk_new"
      onDismiss={() => {}}
    />,
  );
  assert.match(
    markup,
    /POST https:\/\/agent\.example\.test\/api\/public\/webhooks\/agents\/whk_new/,
  );
  assert.match(markup, /Copy URL<\/button>/);
  assert.match(markup, /only a masked preview is\s+shown/);
  assert.match(markup, /role="status"/);
});

test("lazy route fallback is an accessible loading status", () => {
  const markup = renderToStaticMarkup(<ViewLoading />);
  assert.match(markup, /role="status"/);
  assert.match(markup, /Loading view…/);
});
