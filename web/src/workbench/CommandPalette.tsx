import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useNavigate } from "react-router-dom";

import { I } from "./icons";
import { CommandPaletteContext } from "./command-palette-state";
import {
  filterPaletteCommands,
  groupPaletteCommands,
  nextPaletteIndex,
  type PaletteCommand,
} from "./command-palette-model";
import { api } from "@/lib/api";
import { pushExternalToast, ToastContext } from "@/context/toast-state";
import type { AgentRecord } from "@/lib/types";

export function CommandPaletteProvider({ children }: { children: ReactNode }) {
  const [isOpen, setIsOpen] = useState(false);
  // Element that had focus when the palette opened; focus returns there on close.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const rememberFocus = () => {
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    returnFocusRef.current = active instanceof HTMLElement ? active : null;
  };
  const open = useCallback(() => {
    rememberFocus();
    setIsOpen(true);
  }, []);
  const close = useCallback(() => setIsOpen(false), []);
  const toggle = useCallback(() => {
    setIsOpen((current) => {
      if (!current) rememberFocus();
      return !current;
    });
  }, []);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      const isModifier = event.metaKey || event.ctrlKey;
      if (isModifier && event.key.toLowerCase() === "k") {
        event.preventDefault();
        toggle();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [toggle]);

  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !isOpen) {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      if (target?.isConnected) target.focus();
    }
    wasOpen.current = isOpen;
  }, [isOpen]);

  const value = useMemo(() => ({ open, close, toggle, isOpen }), [open, close, toggle, isOpen]);
  return (
    <CommandPaletteContext.Provider value={value}>
      {children}
      {isOpen ? <CommandPaletteDialog onClose={close} /> : null}
    </CommandPaletteContext.Provider>
  );
}

const kbdStyle = {
  fontFamily: "var(--font-mono)",
  border: "1px solid var(--line-2)",
  padding: "1px 5px",
  borderRadius: 4,
  background: "var(--ink)",
} as const;

export function CommandPaletteDialog({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const toast = useContext(ToastContext);
  const pushToast = toast?.push ?? pushExternalToast;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [runningAgentId, setRunningAgentId] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const optionId = (index: number) => `${baseId}-opt-${index}`;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog && !dialog.open) {
      // Modal: the browser makes the rest of the page inert and keeps Tab inside.
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    inputRef.current?.focus();
    return () => {
      if (dialog?.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);

  useEffect(() => {
    let mounted = true;
    api
      .listAgents()
      .then((next) => mounted && setAgents(next))
      .catch(() => mounted && setAgents([]));
    return () => {
      mounted = false;
    };
  }, []);

  const go = (path: string) => {
    onClose();
    navigate(path);
  };

  const runAgentCommand = async (agentId: string, agentName: string) => {
    setRunningAgentId(agentId);
    try {
      const response = await api.runAgent(agentId);
      if (response.approval) {
        pushToast({
          tone: "warn",
          title: `${agentName} needs tool approval`,
          description: "Approve its tools in the agent editor, then run it again.",
        });
        go(`/agents/${encodeURIComponent(agentId)}`);
        return;
      }
      pushToast({ tone: "success", title: `Started ${agentName}` });
      go("/runs");
    } catch (error) {
      setRunningAgentId(null);
      // api.ts already announces 401 and 5xx failures; surface everything else here.
      if ((error as { surfaced?: boolean } | null)?.surfaced) return;
      pushToast({
        tone: "error",
        title: `Could not run ${agentName}`,
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const commands = useMemo<PaletteCommand[]>(() => {
    const build: PaletteCommand[] = [
      {
        id: "action-open-builder",
        label: "Open Builder",
        hint: "Default workspace home",
        group: "Build",
        keywords: "builder build app code home",
        icon: "code",
        perform: () => go("/builder"),
      },
      {
        id: "action-new-build",
        label: "Start from prompt",
        hint: "Describe an app or agent",
        group: "Build",
        keywords: "new build prompt app agent",
        icon: "sparkle",
        perform: () => go("/builder"),
      },
      {
        id: "action-new-project",
        label: "New project",
        hint: "Create from the builder",
        group: "Build",
        keywords: "new project agent app create",
        icon: "plus",
        perform: () => go("/builder"),
      },
    ];
    const primary: PaletteCommand[] = [
      {
        id: "nav-projects",
        label: "Projects",
        group: "Projects",
        keywords: "projects agents bot",
        icon: "layout",
        perform: () => go("/agents"),
      },
      {
        id: "nav-runs",
        label: "Runs",
        group: "Runs",
        keywords: "runs activity history",
        icon: "activity",
        perform: () => go("/runs"),
      },
      {
        id: "nav-settings",
        label: "Settings",
        group: "Settings",
        keywords: "settings members keys workspace audit",
        icon: "settings",
        perform: () => go("/settings"),
      },
    ];
    const advanced: PaletteCommand[] = [
      {
        id: "nav-dashboard",
        label: "Dashboard",
        group: "Advanced",
        keywords: "dashboard home",
        icon: "home",
        perform: () => go("/dashboard"),
      },
      {
        id: "nav-workflows",
        label: "Workflows",
        group: "Advanced",
        keywords: "workflows brief plan blockers",
        icon: "flow",
        perform: () => go("/workflows"),
      },
      {
        id: "nav-providers",
        label: "Providers",
        group: "Advanced",
        keywords: "providers integrations llm tools env",
        icon: "key",
        perform: () => go("/integrations"),
      },
      {
        id: "nav-operations",
        label: "Operations",
        group: "Advanced",
        keywords: "operations health alerts jobs",
        icon: "pulse",
        perform: () => go("/operations"),
      },
      {
        id: "nav-sandbox",
        label: "Sandbox",
        group: "Advanced",
        keywords: "sandbox docker exec terminal",
        icon: "cpu",
        perform: () => go("/sandbox"),
      },
      {
        id: "nav-activation",
        label: "Activation",
        group: "Advanced",
        keywords: "activation onboarding",
        icon: "rocket",
        perform: () => go("/activation"),
      },
      {
        id: "nav-billing",
        label: "Billing & plan",
        group: "Advanced",
        keywords: "billing usage spend",
        icon: "card",
        perform: () => go("/billing"),
      },
      {
        id: "nav-roles",
        label: "Roles & permissions",
        group: "Advanced",
        keywords: "roles permissions access",
        icon: "shield",
        perform: () => go("/roles"),
      },
      {
        id: "nav-sso",
        label: "SSO & auth",
        group: "Advanced",
        keywords: "sso saml auth",
        icon: "lock",
        perform: () => go("/sso"),
      },
      {
        id: "nav-secrets",
        label: "Secrets vault",
        group: "Advanced",
        keywords: "secrets vault env",
        icon: "vault",
        perform: () => go("/secrets"),
      },
      {
        id: "nav-webhooks",
        label: "Webhooks",
        group: "Advanced",
        keywords: "webhooks triggers",
        icon: "webhook",
        perform: () => go("/webhooks"),
      },
      {
        id: "nav-rate-limits",
        label: "Rate limits",
        group: "Advanced",
        keywords: "rate limits quota",
        icon: "gauge",
        perform: () => go("/rate-limits"),
      },
      {
        id: "nav-notifications",
        label: "Notifications",
        group: "Advanced",
        keywords: "notifications channels alerts",
        icon: "bell",
        perform: () => go("/notifications"),
      },
    ];
    const agentCommands: PaletteCommand[] = agents.flatMap((a) => [
      {
        id: `open-agent-${a.id}`,
        label: a.name,
        hint: a.description || a.model || "Open project",
        group: "Projects",
        keywords: `open view project agent ${a.name} ${a.id} ${a.description ?? ""} ${a.model ?? ""}`,
        icon: "bot",
        perform: () => go(`/agents/${a.id}`),
      },
      {
        id: `run-agent-${a.id}`,
        label: `Run ${a.name}`,
        hint: a.triggerKind ? `Start ${a.triggerKind} run` : "Start manual run",
        group: "Runs",
        keywords: `run start execute agent ${a.name} ${a.id} ${a.description ?? ""} ${a.model ?? ""}`,
        icon: "play",
        perform: async () => runAgentCommand(a.id, a.name),
      },
    ]);
    return [...build, ...primary, ...agentCommands, ...advanced];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents]);

  const { groups, ordered } = useMemo(
    () => groupPaletteCommands(filterPaletteCommands(commands, query)),
    [commands, query],
  );
  const clampedIndex = ordered.length === 0 ? -1 : Math.min(activeIndex, ordered.length - 1);
  const activeCommand = clampedIndex >= 0 ? ordered[clampedIndex] : undefined;

  useEffect(() => {
    if (clampedIndex < 0) return;
    const option = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${clampedIndex}"]`,
    );
    option?.scrollIntoView?.({ block: "nearest" });
  }, [clampedIndex]);

  const handleKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (["ArrowDown", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      setActiveIndex((i) => nextPaletteIndex(Math.max(i, 0), event.key, ordered.length));
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeCommand) void activeCommand.perform();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="wb-palette"
      aria-label="Command palette"
      aria-modal="true"
      onCancel={(event) => {
        // Escape: let React state own the close so focus returns correctly.
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        // A click on the dialog box itself (not its content) is a backdrop click.
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="wb-palette-panel">
        <div className="wb-palette-search">
          <I.search size={16} style={{ color: "var(--silver-400)" }} aria-hidden="true" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKey}
            placeholder="Search commands, agents, settings…"
            aria-label="Search commands"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={clampedIndex >= 0 ? optionId(clampedIndex) : undefined}
            autoComplete="off"
            spellCheck={false}
            className="field"
            style={{
              background: "transparent",
              border: "none",
              padding: 0,
              fontSize: 15,
              color: "var(--silver-50)",
              outline: "none",
              boxShadow: "none",
            }}
          />
          <kbd style={{ ...kbdStyle, fontSize: 10, color: "var(--silver-300)" }}>ESC</kbd>
        </div>

        <div
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label="Commands"
          className="wb-palette-list"
        >
          {ordered.length === 0 && (
            <div
              role="presentation"
              className="muted"
              style={{ padding: 22, textAlign: "center", fontSize: 13 }}
            >
              No commands match.
            </div>
          )}
          {groups.map(({ group, commands: groupCommands }) => {
            const headingId = `${baseId}-group-${group}`;
            return (
              <div key={group} role="group" aria-labelledby={headingId}>
                <div
                  id={headingId}
                  role="presentation"
                  className="kicker"
                  style={{ padding: "10px 16px 6px", color: "var(--silver-500)" }}
                >
                  {group}
                </div>
                {groupCommands.map((cmd) => {
                  const idx = ordered.indexOf(cmd);
                  const active = idx === clampedIndex;
                  const Ico = I[cmd.icon] || I.home;
                  return (
                    <div
                      key={cmd.id}
                      id={optionId(idx)}
                      role="option"
                      aria-selected={active}
                      data-palette-index={idx}
                      className={`wb-palette-option${active ? " active" : ""}`}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        void cmd.perform();
                      }}
                    >
                      <Ico size={14} className="wb-palette-icon" aria-hidden="true" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 13.5, color: "var(--silver-50)" }}>{cmd.label}</div>
                        {cmd.hint && (
                          <div
                            className="mono muted"
                            style={{
                              fontSize: 11,
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {cmd.hint}
                          </div>
                        )}
                      </div>
                      {cmd.id === `run-agent-${runningAgentId}` && (
                        <span className="spin" aria-label="Starting run">
                          <I.refresh size={12} />
                        </span>
                      )}
                      {active && (
                        <span className="mono muted" style={{ fontSize: 10 }} aria-hidden="true">
                          ↵
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        <div className="wb-palette-foot mono muted" aria-hidden="true">
          <span>
            <kbd style={kbdStyle}>↑↓</kbd> Navigate
          </span>
          <span>
            <kbd style={kbdStyle}>↵</kbd> Run
          </span>
          <span style={{ marginLeft: "auto" }}>
            <kbd style={kbdStyle}>ESC</kbd> Close
          </span>
        </div>
      </div>
    </dialog>
  );
}
