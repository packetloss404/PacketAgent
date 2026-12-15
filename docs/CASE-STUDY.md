# PacketAgent engineering case study

PacketAgent is a personal open-source project by Ian Walmsley
(`packetloss404`). It is a working self-hosted service with one private
deployment. It is not a commercial product and makes no claim of customer
usage or scale. This document explains what the system is, why it is built the
way it is, and what the 0.2.0 engineering review changed, with the evidence for
each claim.

## Background

PacketAgent started as TaskLoom, a prompt-to-app and agent workbench. In 2026
it was renamed and refocused as the runtime for durable autonomous Workers in
the Packet suite: PacketBench plans and builds work, PacketCode is the terminal
coding environment, PacketChat is the conversational surface, PacketPhone the
mobile approval surface, and PacketAgent runs Workers after the originating
application has closed.

The original problem is that "an agent that keeps working" is usually an
unbounded token loop with credentials attached. That is expensive, unsafe and
hard to audit. PacketAgent instead treats a Worker as an event-driven, bounded
job with six invariants (from [`AGENTS.md`](../AGENTS.md)):

- bounded by time, cost, iterations, failures and permissions;
- permissioned at the runtime tool boundary;
- resumable from a durable checkpoint;
- safe against duplicate external effects;
- auditable through events, evidence and provenance; and
- stoppable and revocable independently of the client that created it.

## Constraints

- **Self-hosted first.** One Node 22 process (or container) on hardware the
  operator owns. No managed queue, no vendor control plane.
- **Three storage modes.** JSON for contributors, SQLite for a single node,
  managed Postgres for shared processes. Every persisted record must behave the
  same in all three, which the test suite checks with parity tests.
- **Bring your own model key.** Anthropic, OpenAI, Gemini, OpenRouter, MiniMax
  and local Ollama/vLLM-compatible servers, routed per task.
- **Untrusted code and untrusted packages.** Generated code and Worker commands
  run in a no-network Docker sandbox; packages from other Packet products
  arrive over an authenticated API and must not widen their own permissions.

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    WB[Web workbench<br/>React 19 + Vite]
    PB[PacketBench / PacketChat / PacketPhone]
  end
  subgraph Server[PacketAgent process - Hono REST + SSE]
    API[Routes, RBAC, CSRF,<br/>rate limits]
    ACT[Activation envelope<br/>manual / cron / webhook / alert / queue]
    SCH[Persistent scheduler<br/>retry, dead-letter, leader election]
    SUP[Bounded supervisor<br/>plan - act - evaluate - checkpoint - decide]
    POL[Policy + budgets<br/>verb/resource grants, rolling cost]
    OBS[Evidence, rollups,<br/>retention]
  end
  subgraph Isolation
    SBX[Docker sandbox<br/>no network]
    NET[Pinned network client<br/>SSRF checks]
  end
  DB[(JSON / SQLite /<br/>managed Postgres)]
  LLM[LLM providers]
  WB --> API
  PB --> API
  API --> ACT --> SCH --> SUP
  SUP --> POL
  SUP --> LLM
  SUP --> SBX
  SUP --> NET
  SUP --> OBS
  API --> DB
  SCH --> DB
  SUP --> DB
  OBS --> DB
```

A trigger becomes an **activation envelope** with a delivery identity, so a
repeated webhook delivery creates one run, not two. The scheduler runs a
`worker.run` job that leases the run and drives the **supervisor** through
plan, act, evaluate, checkpoint and decide phases. Every tool call is
authorized again at the tool boundary against the version's compiled
verb/resource grants, and every provider call reserves cost against per-run
and rolling budgets before it is made. Mutating tools record prepared and
completed **effect receipts**, so a run that restarts after a crash does not
repeat an effect it already completed, and quarantines itself when it cannot
prove that. Events and evidence are digest-chained and feed deterministic
rollups that answer "what did it do, why did it stop, what did it cost, does
it need a person".

## Design decisions and trade-offs

| Decision                                                                        | Alternative considered             | Why                                                                                                                                                                              |
| ------------------------------------------------------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One process with a persisted job queue and pluggable leader election            | External queue (Redis, SQS)        | Keeps self-hosting to one service; the queue lives in the same store as the data it changes, so admission and enqueue commit together. Cost: throughput is bounded by the store. |
| Store the whole control plane through one store abstraction with three backends | A relational schema per backend    | Let the project move from JSON to SQLite to Postgres without rewriting services. Cost: whole-store loads, which the 0.2.0 performance work had to contain.                       |
| Version-immutable Worker definitions with compiled permission grants            | Mutable agents with runtime checks | A deployment can never broaden what its version declared, and audits can name the exact version that acted.                                                                      |
| Effect receipts plus quarantine instead of "retry and hope"                     | Idempotent tools only              | Most real tools (Slack, GitHub, email) are not idempotent; recording intent before the effect lets recovery choose between finishing, skipping and stopping.                     |
| Fail closed when a price, a sandbox or a hardened driver is missing             | Best-effort fallbacks              | A Worker that silently runs unpriced or unsandboxed breaks the invariants the product exists to provide.                                                                         |

## The 0.2.0 engineering review

### Method

The review treated the existing code as unverified, even where tests passed.

1. **Baseline.** Typecheck, lint, Prettier, 1,768 API tests (1,765 passed, 3
   intentionally skipped live-interoperability probes), 72 web tests, the web
   build and `npm audit` (22 findings) were recorded before any change.
2. **Independent review.** Seven reviewers, each limited to one area and
   forbidden to edit, reported evidence-backed findings: server security,
   Worker runtime, Packet-product trust, storage and performance, providers and
   sandbox, web workbench, and dependencies/build/docs. The workbench was also
   inspected in a real browser at desktop and phone widths.
3. **Verification before fixing.** Each finding was traced in the code before
   it was assigned. Findings that could not be confirmed were not fixed.
4. **Parallel implementation with file ownership.** Seven implementers worked
   in separate Git worktrees with disjoint file ownership, so their targeted
   tests could not collide on the shared JSON store file and their branches
   merged without conflicts. Each added regression tests that fail without
   the fix where practical.
5. **Integration and re-review.** After merging, the full suite ran on the
   integrated branch, and separate reviewers who had not seen the work
   reviewed the diff.

### Security findings and fixes

- **Cross-tenant system jobs (High).** The public jobs API accepted any job
  type, so a workspace admin could enqueue the runtime's own alert, metrics and
  Worker jobs with payload overrides that pruned other tenants' history and
  fired their alert-triggered Workers. The API now rejects the reserved
  namespaces (`cda3e57`).
- **Guessable, globally colliding webhook references (High).** Worker webhook
  triggers were matched across all workspaces by an author-chosen string with
  no length or uniqueness requirement; a second tenant reusing a reference
  made both webhooks fail permanently. New references must be at least 24
  characters and unique across active deployments, and the `legacy-agent:`
  prefix is reserved for projected legacy Agents (`4d876aa`, `0a7134e`). The
  rule is a length floor, so authors should still generate references
  randomly.
- **Secret exfiltration through Packet-product packages (High).** A credential
  allowed to deploy could ship a package that declared any workspace vault
  reference and an HTTP capability on its own URL, and approve that
  capability itself. Credentials now carry an operator-set allowlist of vault
  references, checked before compilation and again inside the receipt
  transaction; deployments, events and attention are scoped to the product
  that created them; provenance and signing keys must match the caller
  (`55998ea`).
- Smaller fixes: forced manual trigger for authenticated runs (approval
  bypass), admission before account existence in registration (enumeration),
  authenticated activation summaries, cross-site and content-type checks on
  login, a per-account login limit, an overall network deadline, NAT64 and
  Teredo SSRF blocks, HTTPS-only PacketChat, and delivery-time PacketPhone
  tokens.
- **Dependencies.** 22 advisories (3 critical, 6 high) went to 0 with
  same-major upgrades plus nodemailer 9 to 10, whose only breaking change is a
  Node 20 floor. One of them, the `@hono/node-server` `serveStatic`
  path-decoding bypass, was reachable on the authenticated artifact route.

### Keeping Workers bounded

- **Dead-lettered runs looped forever.** When a run's execution job failed its
  last attempt, recovery saw a "running" run with no lease and no queued job
  and requeued the failed job every 30 seconds, emitting a start event and
  notifications each time. Recovery now ends such a run with an explicit cause
  (`c61f46c`).
- **Tool-call identity.** Ollama numbers tool calls `ollama-0`, `ollama-1` in
  every turn. The supervisor used those ids as run-wide action identities, so
  the second iteration failed checkpoint validation and could reuse a one-time
  approval for a different call. Calls now get run-unique ids
  (`iteration:index:providerId`) while the provider id is kept for replay;
  old checkpoints still restore.
- **Cost budgets that were not.** OpenAI returns dated snapshot names, which
  missed the alias-keyed price table, so every OpenAI call cost $0; any
  unpriced model did the same. Unpriced usage is now flagged and charged the
  call's full reservation; an intermediate fix charged an estimate from the
  provider's own price table, and the final review rejected it because open
  catalogues route to models far dearer than any listed rate. Current Claude
  and OpenAI snapshot models are priced
  (`d671e1b`, `0cf4e76`). Evaluation-phase provider errors are now charged
  too.

### Reliability and performance

The production incident recorded in [`HANDOFF.md`](../HANDOFF.md) (a container
that stopped answering health checks after seven weeks with 127,500 terminal
jobs) was caused by unbounded history plus whole-store rewrites. 0.2.0 removes
the remaining write amplification on the request path and bounds the other
growing collections. Measurements were taken on the development machine with
synthetic data, before and after, under the same conditions:

| Change                                               | Before                            | After                      | Commit    |
| ---------------------------------------------------- | --------------------------------- | -------------------------- | --------- |
| SQLite load, 50k rows                                | 8,381.7 ms                        | 157.9 ms                   | `07a6f35` |
| Idle JSON mode, 60 scheduler polls on a 2 MB store   | 60 file writes, 22.17 ms per poll | 0 writes, 0.18 ms per poll | `a26552b` |
| Observability rollups, 2,000 runs / 40k events       | 144,551 ms                        | 755 ms                     | `a90daba` |
| Workbench JavaScript before first paint (main chunk) | 390.7 kB (94.4 kB gzip)           | 41.3 kB (12.4 kB gzip)     | `c52df84` |

- Every authenticated request used to run a full-store write transaction just
  to update a session's last-access time, serializing all requests. Sessions
  are now read without a lock and the timestamp is written at most every five
  minutes (`069f8e8`). A test using SQLite's `data_version` proves fresh
  sessions cause no write.
- An unreadable JSON store used to be replaced with seed data, including the
  demo owner accounts. It now raises on read errors, and moves an unparseable
  file to `.corrupt-<timestamp>` and stops startup instead of seeding;
  `PACKETAGENT_RESEED_ON_CORRUPT=true` opts back in outside production
  (`a26552b`, `9c60f2f`).
- Backups used to copy the live SQLite file; they now use `VACUUM INTO` and
  must pass `PRAGMA integrity_check` (`f5f1588`).
- Retention is on by default for Worker evidence and now covers activities,
  agent runs and settled budget reservations. Notification deliveries were
  deliberately left unpruned because their keys are the send-once guard
  (`6115059`).

### Workbench

A browser check at 375 px showed the Worker runs page 904 px wide because the
sidebar never collapsed. The shell is now responsive with an off-canvas drawer
that is inert when closed. Other fixes: rotating a webhook no longer discards
the new URL, failed refreshes keep loaded data, an expired session returns to
sign-in, the Worker run page no longer replays up to 500 events into one
detail request each, destructive actions confirm through a native modal
dialog, and the command palette follows the visible order with proper
combobox semantics.

## Testing strategy

- **Unit and integration tests** run with Node's built-in test runner. Store
  behaviour is tested against JSON, SQLite and a fake managed-Postgres client
  for parity.
- **Adversarial gates** from the W-series loops (policy bypass, lease theft,
  crash injection, callback replay) remain in the suite.
- **Browser gate.** `npm run verify:workbench-browser` drives the built
  workbench with Playwright through sign-in, Builder, the command palette, the
  Worker operations view and all twelve Admin tabs, and fails on any console
  error.
- **Image gate.** CI now builds the container and boots it as a non-root,
  read-only runtime until it reports ready.

Results on the 0.2.0 release candidate: 1,890 API tests (1,887 passed, 3
skipped live probes, 0 failed), 113 of 113 web tests, typecheck, lint and
Prettier clean, `npm audit` 0. The suite grew by 122 API and 41 web tests.

## Deployment

The release is a Node 22 service or a container image built from the
repository `Dockerfile`. The compose file runs it read-only, as a non-root
user, with dropped capabilities, a PID limit and a health check; Docker access
for the sandbox is opt-in and documented as root-equivalent. Production
requires HTTPS origins for the workbench and a separate preview hostname.

## Remaining limitations

These are recorded with acceptance criteria in [`BACKLOG.md`](../BACKLOG.md):

- Webhook-reference uniqueness is checked just before the activation
  transaction rather than inside it.
- `validateWorkerPersistence` is still quadratic and dominates read-model
  latency on large stores.
- Managed Postgres stores the control plane as one JSON document, so its writes
  still scale with the dataset.
- A run that never acquired its lease stays queued after its only job
  dead-letters.
- The per-account sign-in limit counts attempts before the password check, so
  an attacker who knows an email address can block its new sign-ins for one
  window.
- Some store-mode checks still compare `PACKETAGENT_STORE` case-sensitively.
- Live PacketChat and PacketPhone interoperability is not certified.
- Worker browser and SQL tools fail closed until hardened drivers exist.

## Lessons

- **Passing tests described the code, not the threat model.** The suite had
  1,768 green tests, yet the cross-tenant job API, the webhook collision and
  the credential-reference path all passed them, because no test asked "what
  if the caller is a different tenant or product?" The new tests ask that.
- **Budgets need a fail-closed unknown.** Pricing that defaulted to zero
  turned the cost bound off without any error. An explicit `costUnknown`
  makes the failure visible and safe.
- **Write amplification hides in conveniences.** The per-request session
  touch and the idle scheduler poll each looked harmless; together with a
  whole-store backend they were the shape of the earlier outage.
- **Parallel work needs isolation more than coordination.** Separate worktrees
  with disjoint file ownership let seven change sets merge with no
  conflicts and no shared test state.
