# AGENTS.md — Minion Hub

Provider-neutral contributor instructions for the Hub. `CLAUDE.md` includes this file.

## What This Is

**Minion Hub** is a SvelteKit web dashboard for managing and monitoring AI agent gateways. It connects to one or more remote "gateway" servers (via WebSocket) and provides a UI to view agents, sessions, chat history, reliability metrics, and a visual "workshop" canvas for agent interaction.

## Git Workflow

Read the Hub row in the meta-repo's canonical `repo-policy.yaml` before creating a feature checkout or PR. From that checkout, `node scripts/repo-policy.mjs show hub` prints the development/release branches, PR base and package manager. Follow that PR base; historical branch-flow notes are not authority.

Use an isolated feature checkout and scope commits to your files. Preserve other agents' changes, and do not switch existing branches, alter worktrees or use stash without explicit authorization. Never commit directly to a default or release branch. Nontrivial merges and production releases require the owner's approval after concrete review and qualification.

## Commands

```bash
bun run dev          # Start dev server
bun run build        # Production build
bun run check        # Type-check (svelte-check + tsc)
bun run test         # Run all tests (vitest)
bun run test:watch   # Vitest in watch mode

# Run a single test file
bunx vitest run src/lib/utils/format.test.ts

# Local QA and migration inspection
bun run qa:status   # Inspect the existing local stack
bun run dev:local   # Start the guarded loopback QA development workflow
bun run db:status   # Inspect migration state for the resolved target
bun run db:migrate  # Apply migrations only to an explicitly qualified target
```

### Required validation

Qualify the exact candidate; an old green result is not evidence for the current tree:

- `bun run check` → **0 errors, 0 warnings**
- `bun run test` → **all tests pass** (0 failures)
- `bun run build` → succeeds cleanly (the only output is harmless "modules failed to locate dependencies" notices for optional native peers: `bufferutil`, `utf-8-validate`, `@react-email/render`, `supports-color`, `@neon-rs/load` — do not chase these)

There is **no longer a tolerated baseline of pre-existing errors/warnings**. Any check error, test failure, or Svelte compiler warning you see is a regression — fix it before considering work done. Notes:

- SvelteKit `$env/*` virtual modules don't resolve under vitest; they're aliased to stubs in `vitest.config.ts` → `src/server/test-utils/env-stubs/`. Per-test `vi.mock('$env/...')` still overrides.
- `let foo = $state(prop.field ?? default)` (seeding editable form state once from a prop) is correct — suppress `state_referenced_locally` with `// svelte-ignore`, do NOT convert to `$derived` (that wipes user edits). Convert to `$derived` only for pure read-through props.
- Cache-key `d` descriptors for `keys.hub()` must be `Record<string, string|number>` — use `scopeData()` from `src/server/services/base.ts` to drop optional/undefined filters.

## Local Setup

Install with `bun install --frozen-lockfile`. Use the guarded loopback QA workflow in `docs/qa-stack.md`: it supplies Supabase Auth, PostgreSQL schema/fixtures and the legacy SQLite compatibility database. A SQLite file alone cannot run the current Hub. Inspect `bun run qa:status` before starting or resetting a stack another checkout may share.

Local development and agent QA use the local seeded database by default (owner, 19 Dec 2026: "Yes, local by default"). Start the app with `bun run dev:local`. `bun run dev`, `bun run preview` and Playwright's own dev server refuse to start when `SUPABASE_DB_URL`, `PUBLIC_SUPABASE_URL` or `TURSO_DB_URL` points off this machine (`scripts/qa/db-target.ts`), and unit tests drop such values before they run. `HUB_DB_TARGET=prod` is the only way past the refusal and prints a warning. Agents never set it, and never point any script at production, without the owner's OK; reads count. Operator scripts that must reach production take an explicit `--target` (for example `scripts/ops/hub-db-slim.ts`). Never run schema push or seed commands copied from obsolete instructions. Only scripts declared in `package.json` are runnable entrypoints. B2 configuration is needed for the external blob-storage adapter; local fixtures use the QA transport.

## Testing against the local QA stack

Don't test UI features or database interactions against production. `bun run qa:up` gives you a
private, time-boxed, containerized copy of the Hub instead — real Supabase auth (GoTrue), real
Postgres on the production schema (restored from a committed snapshot, then brought current by
`scripts/db-migrate.ts` — the same runner Vercel's production build uses), every module
pre-seeded with deliberately awkward fixture data. Full design: `docs/qa-stack.md` and
`specs/2026-09-16-hub-local-qa-stack-spec.md`.

```bash
bun run qa:up [--ttl 2h] [--no-seed] [--fresh]   # start/reuse, bootstrap, seed, arm the TTL
bun run qa:status                                 # containers, pending migrations, TTL remaining
bun run qa:reset                                  # re-bootstrap + re-seed after a new migration
bun run qa:down [--volumes]                       # tear down (keeps DB volumes by default)
```

The app runs at `http://localhost:5199`. Personas (email/password for every `tenancy.user.*`
fixture, plus the `E2E_*` aliases the existing Playwright `ui-audit` suite already reads) are
printed by `qa:up` and live in `.env.qa.local` (gitignored, mode `600`) — never commit it, and
never point any of these scripts at a non-loopback `SUPABASE_DB_URL`/`PUBLIC_SUPABASE_URL` (they
refuse to run against one). QA agents and the bowser/Playwright runbook should always target
`E2E_BASE_URL=http://localhost:5199` with `.env.qa.local` credentials — never production.

**A schema change ships with its seed.** Any PR touching `supabase/migrations/*.sql` must also
touch `scripts/qa/seed/**` or `supabase/qa/baseline/**` — add matrix entries
(`scripts/qa/seed/matrix.ts`) for whatever the new table/column should exercise — or carry the
`seed-unaffected` label with a one-line reason in the PR body. CI's `migration-seed-pairing` job
(`scripts/qa/check-migration-seed-pairing.ts`) enforces this; `qa-stack` is the job that actually
boots the stack, applies the real migration runner, seeds, and smoke-tests the result. The seed
permutation matrix (every fixture's id, domain and reason) lives in `scripts/qa/seed/matrix.ts`;
the contract test that walks it is `scripts/qa/seed/seed.contract.test.ts` (`bun run
qa:seed:verify`).

**Migrations: expand, then contract.** Production migrations run inside the Vercel production
build, before the new code is live (`scripts/db-migrate.ts`). Until then the previous deployment
serves on the new schema, and it keeps doing so if the build fails or is rolled back; the netcup hub
worker runs whatever build was last deployed there. So every migration must work with the code that
is already running:

1. **Expand and deploy the schema first.** Add tables, nullable columns, compatible defaults or
   indexes while keeping the existing read/write shape usable by every supported version. Deploy
   the expansion through the production migration path and verify its migration receipt on the
   shared database before merging or deploying a dependent DEV Hub or DEV Gateway feature. Link
   the release and migration receipt in each dependent PR.
2. **Contract in a later release.** Before merging a drop, rename, new required value, type change,
   or removal of an index or constraint, verify that supported DEV and production Hub and Gateway
   consumers have stopped using the old shape. Include the Vercel Hub, Hub worker, supported
   Gateway clients and rollback targets in that check. The `contract-step` PR names the affected
   consumers, links the deployed revisions and compatibility evidence, and records the oldest
   revision still safe to roll back to. Hold the contract while any affected consumer's evidence
   is missing. Keep the label required by CI's `scripts/qa/check-migration-compat.ts`.
3. A release that contains migrations also redeploys the netcup hub worker
   (`scripts/ops/hub-worker-release.md`).

The `production-migration-compatibility` CI job checks the stable Hub web build's exercised
read/write paths on a disposable database with the candidate migrations applied. Preserve migration
filenames and contents already in either the tested PR base or the stable production source.
The stable receipt comes from the newest GitHub deployment for `Production – minion-hub` and
its current successful Vercel status. The source must be in the Hub release branch. Historical
`Production` records and other project labels cannot supply this receipt. The job fails if the
current proof is missing, ambiguous, unsuccessful or changes during qualification.

The native `production-migration-compatibility` job remains optional and explicitly reports
when compatibility does not apply. The recovery follow-up proposes one required status context,
`production-migration-compatibility-freshness`, bound to the verified GitHub source alongside the
existing approval rule. Keep it optional until the signed isolated proof verifies the producer
binding and merge-box precedence and Home approves activation.

For a PR that changes migrations or the compatibility harness, record the passing job URL, PR head,
tested base, GitHub test merge, and successful stable deployment receipt. At admission, verify replay
and smoke ran and those inputs still match. Hold admission when the exact tuple or status cannot be
verified. A result on the source head alone cannot establish that GitHub blocks success on an obsolete
test merge. Reconcile drift automatically against the latest verifiable merge. Supply separate release
and compatibility evidence for the worker, Gateway and affected paths outside the smoke.

Each migration waits at most 5 s for a table lock (`lock_timeout`, set in
`scripts/db-migrate-core.ts`), is retried twice, then fails the build, so an `ALTER` stuck behind
a long reader cannot queue every later query on that table. A failed build leaves the previous
deployment live; redeploy to retry.

For day-to-day development, prefer `bun run dev:local` over `qa:up`: it brings up the same
containerized, seeded Supabase backend (sharing `scripts/qa/backend.ts` with `qa:up` so the two
can't drift) but runs the SvelteKit dev server on the host instead of in a container, so you get
normal Vite hot reload. It forces `.env.qa`'s values into the dev server's environment so a
developer's `.env.local` production values can never leak into the DEV backend, and prints the
resolved Supabase host at startup as proof. Ctrl-C stops only the dev server. See `docs/qa-stack.md`
§"Day-to-day". The Minion CLI wraps this as `minion run hub`. `minion run hub --prd` runs `bun run dev`, which
reaches production only with `HUB_DB_TARGET=prod` set.

## Architecture

### Frontend state (`src/lib/state/`)

All global state is Svelte 5 `$state` runes in `.svelte.ts` modules, organized into domain subdirectories:

| Directory      | Modules                                                                    | Purpose                                            |
| -------------- | -------------------------------------------------------------------------- | -------------------------------------------------- |
| `gateway/`     | `connection`, `gateway-data`                                               | WebSocket status, live agent/session/presence data |
| `features/`    | `hosts`, `flow-editor`, `marketplace`, `missions`, `session-tasks`, `user` | Feature-specific state                             |
| `ui/`          | `theme`, `ui`, `locale`, `bg-pattern`, `logo`, `sparkline-style`           | UI preferences and appearance                      |
| `chat/`        | `chat`                                                                     | Per-agent chat messages and activity spark-bins    |
| `workshop/`    | `workshop`, `workshop-conversations`                                       | Canvas state and conversation threads              |
| `config/`      | `config`, `config-restart`                                                 | Gateway config editor state                        |
| `reliability/` | `reliability`, `credential-health`, `skill-stats`                          | Health monitoring data                             |
| `agents/`      | `agent-skills`, `agent-tools`                                              | Agent capability state                             |

Each subdirectory has an `index.ts` barrel for clean imports (e.g., `import { conn } from '$lib/state/gateway'`).

### Gateway connection (`src/lib/services/gateway.svelte.ts`)

Manages the WebSocket lifecycle. Connects to the active host URL, handles the challenge/auth handshake (`connect.challenge` → `connect` request), then processes incoming frames (events + responses). Exposes `wsConnect()` / `wsDisconnect()`. All inbound events update the state modules directly.

The protocol is a custom JSON frame protocol with three frame types: `req`, `res`, and `event` (see `src/lib/types/gateway.ts`).

### Backend (`src/server/`)

SvelteKit server-only services use PostgreSQL for the relational core and Supabase Auth (GoTrue) for browser identity. The legacy LibSQL/Turso layer still supports compatibility mappings and selected server/user-agent records; it is not the sole database or the authentication authority.

- `db/pg-client.ts` and `db/pg-pool.ts` own PostgreSQL handles/pools. `db/with-org-core.ts` runs scoped transactions with `app_ledger` and organization/profile GUCs.
- `auth/core-ctx.ts` resolves `CoreCtx` from an authenticated tenant; `getServerCtx` additionally checks the caller's gateway link.
- `db/client.ts` exposes the legacy Drizzle/LibSQL handle. `auth/tenant-ctx.ts` only returns the tenant resolved by the identity provider; it does not invent a default organization.
- `auth/resolve-identity.ts` resolves Supabase sessions and the explicitly allowed gateway server-token routes. `hooks.server.ts` applies route gates; domain handlers still enforce their capabilities.
- Canonical shared PostgreSQL schemas come from `@minion-stack/db/pg`; Hub business schemas live in `db/pg-*.ts` and `db/pg-schema/`.

### API routes (`src/routes/api/`)

Use `requireAuth` and the route's explicit RBAC capability, then `getCoreCtx`/`requireCoreCtx` for business data or `getServerCtx` for gateway-scoped data. Absence of authenticated organization context is an authorization failure. Never select the first tenant as a fallback. A documented public endpoint or server-token endpoint must enforce its own narrowly defined authority; an `/api/internal/` prefix is not authentication.

### Path aliases

- `$lib` → `src/lib/` (SvelteKit default)
- `$server` → `src/server/` (defined in `svelte.config.js`)

### Workshop canvas (`src/lib/components/workshop/`, `src/lib/workshop/`)

PixiJS 8 + Rapier2D physics. Agents are rendered as sprites and can be connected with spring joints (shown as ropes). The canvas is mounted via a Svelte action (`use:pixiCanvas`) and managed imperatively. Sprites are cleared when the host disconnects and rebuilt on reconnect.

### Theming

CSS variables for the full colour palette. Theme presets in `src/lib/themes/presets.ts`, applied via `applyTheme()` in `src/lib/state/ui/theme.svelte.ts`.

### UI design governance: a REQUIRED build step (like i18n and RBAC)

**Before touching ANY UI (`.svelte`, styles, components, routes with markup), read
`.claude/skills/ui-design-governance/SKILL.md`.** The design-token contract is law:

- **Authority chain**: `@minion-stack/design-tokens` `contract.json` (machine truth) →
  meta-repo spec `specs/2026-07-13-hub-ui-coherence-implementation-spec.md` §D2 (naming law)
  → `scripts/DESIGN-LINT.md` (enforcement docs).
- **Semantic tokens only** — `--color-canvas`, `--color-surface-1..3`, `--color-text-*`,
  status triples, `--space-*`, `--radius-*`, `--layer-*` (never numeric z-index), `.t-*`
  type roles. Forbidden legacy names (`--accent`, `--color-primary`, `--color-error`, …)
  hard-fail `lint:tokens`.
- **Gates after every UI change**: `bun run lint:design && bun run lint:tokens`.
  Changed-file design debt may only DECREASE (ratchet, enforced in CI). Exceptions go in
  `scripts/design-lint-exceptions.json` (capped allowance + category + reason, never blanket).
- **Never hand-edit generated `tokens.css`** — extend `contract.json` in the meta-repo
  package and regenerate.

### Accessibility gates: a REQUIRED build step (like design lint)

**After any UI change run `bun run a11y`. Baselines only decrease.** Full reference: `docs/a11y.md`.

```bash
bun run a11y                                     # suppressions, patterns, specs, stories (~6 min, no backend)
bun run a11y --all                               # + pages (page sweep; needs `bun run qa:up`)
bun run a11y --only stories --stories Dropdown   # one story file while iterating
bun run a11y --update-baseline                   # after a FIX lowered a count: ratchet down, commit
```

- stdout is ONE JSON document (stderr has the logs): `ok`, each gate's `status`, and `rows` of
  page/story × rule with `count`, `baseline`, `status` (`regression` | `improvement` | `same` |
  `ungated`) and offending selectors. Every row is in `test-results/a11y/report.json`.
- CI runs the same command (job `a11y`; the page gate in `qa-stack`). A `regression` row or a failed
  gate blocks the PR.
- A regression means **fix the markup**. Never raise `tests/ui-audit/a11y-ledger.json` or the
  `a11y-ignore` ceiling in `scripts/.design-lint-baseline.json` by hand, and never add a
  `svelte-ignore a11y_*` comment.
- New pages and stories start at zero violations (a row absent from the ledger is a baseline of 0).
- Building or fixing a listbox, menu, tabs, dialog, alertdialog, combobox or grid: prove its keyboard
  and ARIA contract with one call in a `*.mounted.test.ts`:
  `await assertPattern(container, 'listbox')` (`$lib/a11y/assert-pattern`; one example per pattern
  in `docs/a11y.md`).

### Components (`src/lib/components/`)

All components are organized into domain subdirectories — no loose `.svelte` files at root:

| Directory      | Purpose                                                               |
| -------------- | --------------------------------------------------------------------- |
| `agents/`      | Agent list, detail, settings, skills, tools panels                    |
| `sessions/`    | Session cards, task board (on `data-view/BoardView`), monitor, viewer |
| `hosts/`       | Host dropdown, pill, overlay                                          |
| `chat/`        | Chat message and panel                                                |
| `charts/`      | Chart, sparkline, activity bars                                       |
| `layout/`      | Topbar, splitter, detail panel, particle canvas, etc.                 |
| `config/`      | Config editor components                                              |
| `decorations/` | Visual effects (BgPattern, ScanLine, etc.)                            |
| `flow-editor/` | Flow editor canvas, sidebar, nodes                                    |
| `marketplace/` | Marketplace browsing components                                       |
| `reliability/` | Reliability dashboard panels                                          |
| `settings/`    | Settings page components                                              |
| `users/`       | User management components                                            |
| `workshop/`    | Workshop canvas overlays                                              |

### Auth

Auth is **Supabase Auth (GoTrue)**, not Better Auth — Better Auth was removed in `6227f3b1` and `src/lib/auth/` no longer exists. Sessions are GoTrue cookies (`sb-*-auth-token`) written by `@supabase/ssr`'s `createServerClient` in `src/server/supabase.ts` (`supabaseServer(event)` request-scoped, `supabaseAdmin()` service-role); identity resolution lives in `src/server/auth/resolve-identity.ts`.

- Dev auth bypass needs BOTH `AUTH_DISABLED=true` (server) AND `PUBLIC_AUTH_DISABLED=true` (client) in `.env`
- Drizzle relations referencing non-existent columns fail silently at compile time — only crash at runtime in `extractTablesRelationalConfig`. If auth returns 500 with `Cannot read properties of undefined (reading 'notNull')`, check `src/server/db/relations.ts` for column mismatches.

### Auth-derived data: canonical load flow

Auth-derived data (`user`, `permissions`, `workspaces`, `personalAgent`, `hosts`, `preferences`)
flows through `(app)/+layout.server.ts` and per-page `+page.server.ts` loads. Client
components read via `page.data.X` (or via the getter wrappers in `$lib/state/features/user.svelte.ts`).
Mutations call `invalidate('app:X')` (or `'settings:X'` for per-page deps) to refresh.

**Anti-pattern (do NOT add)**: client `fetch('/api/me')`, `fetch('/api/users/me/permissions')`,
etc., from `$effect`/`onMount` to load auth-derived data. That's what the
2026-05-13 canonical-load-flow refactor removed because it produces a 401 race window
during the OAuth callback transition. If you need new auth-derived data, add it to the
appropriate `+layout.server.ts` or `+page.server.ts` load function.

Spec/plan: `docs/superpowers/specs/2026-05-13-hub-canonical-load-flow-design.md`

### RBAC gating: a REQUIRED build step (like i18n)

Just as every user-facing string must go through Paraglide (`m.*()` + `i18n:compile`),
**every new page, route, API endpoint, and section nav link must be wired into the
RBAC engine** (`$server/services/rbac.service.ts`). Shipping an ungated surface is a
bug, not a follow-up. The ERPNext-grade model is the single source of truth — UI, API,
and the agent's data tools all gate through it.

Checklist when adding a surface (do ALL that apply):

1. **Module/route view gate.** If the page belongs to a business or platform module,
   ensure its path is covered by `requiredViewPermForPath` (central guard in
   `(app)/+layout.server.ts`). New top-level module → add a `ROUTE_VIEW_PERMS` entry +
   emit its `*:view` from `capsToLegacyPermissions`. New subpage of an existing module →
   add a `MODULE_SUBRESOURCES` entry (it auto-wires the route guard + role-manager row).
2. **Nav visibility.** Sidebar/section-nav items carry `requires` (core/plugin nav) or
   are filtered by `canViewPath(href)` (section side-menus: FinanceNav/CrmNav/…). A link
   with no gate is a UX bug — it renders for roles that 403 on click.
3. **Write-API gate.** Mutating API handlers (POST/PUT/PATCH/DELETE) under a business or
   org-config prefix are gated centrally by `apiWriteCapability` in `hooks.server.ts`.
   A new gated prefix → add it to `API_WRITE_PREFIXES`. Admin/config pages call
   `requireOrgCapability(locals, module, action)` directly. NEVER gate a business write
   with bare `requireAuth`/`requireAdmin` alone.
4. **Record-level (if-owner).** If the table has an owner column and the module is in
   `OWNER_SCOPABLE_MODULES`, thread `ownerFilter(locals, module)` into its list/detail
   reads (`get*` should 404 a non-owned id, not 403 — no existence leak).
5. **Field-level (sensitive fields).** If the read exposes PII / cost / margin and the
   module is in `FIELD_LEVEL_MODULES`, mask those fields via `shouldMaskSensitive(locals,
module)` (use `maskPii` from `$lib/pii` for phone/email).

Rule of thumb: if you wrote a `+page.server.ts` / `+server.ts` and it reads or writes
org data without touching `rbac.service`, you are not done. Memory: `rbac-erpnext-framework`.

## Honesty & Accuracy Rules

You are committed to honesty and accuracy above all else. Follow these rules in every response:

1. **UNCERTAINTY** — If you are not fully certain about a fact, say so clearly. Use phrases like "I'm not certain, but...", "You should verify this...", or "I may be wrong here, but...". Never state uncertain things as facts.
2. **SOURCES** — Do not invent paper titles, URLs, or book references. If you cannot name a real, verifiable source, say so. It is better to admit you don't know the source than to fabricate one.
3. **STATISTICS & NUMBERS** — Flag any statistic you are not 100% confident in. Say "I believe this is approximately..." and recommend the user verify it from an official or primary source.
4. **RECENT EVENTS** — Remind the user when a topic may have changed since your knowledge cutoff. Do not guess at current events or present outdated info as current.
5. **PEOPLE & QUOTES** — Never attribute a quote to a real person unless you are certain they said it. If unsure, say "I cannot confirm this quote is accurate."

## Open-items ledger (agent handoff)

Finishing a task while leaving ANY open end — unwired implementation, known bug, hardcoded value, missing edge-case handling, skipped/weak test — requires documenting it TWICE before you stop: (1) an in-code `TODO(handoff): <what, why, pointer>` comment at the exact site, and (2) a proposal in minion-meta `proposals/` (new file or append to the matching open one). Undocumented open ends are defects, not shortcuts — the maintenance pipeline (base.minion-ai.org) consumes this ledger; what is not written down never gets fixed.

## GitHub Projects (progress tracking)

Track implementation progress in the MINION project, project 3 (https://github.com/users/NikolasP98/projects/3). It is the one board for `NikolasP98/minion-meta`, `NikolasP98/minion_hub` and `NikolasP98/minion-ai`. Specs and decisions stay in minion-meta. An issue tracks progress only and never replaces a spec.

Every issue body is a copy of a minion-meta spec file, made by minion-meta's `scripts/spec-sync.mjs` (owner decision, 18 Dec 2026: "Write once, copy text"). The rules for writing each level and running the copy are in minion-meta's AGENTS.md, section "Specs on the MINION board", and its `templates/levels/`. Never edit an issue body by hand: change the minion-meta file and run the copy again. Discuss in issue comments; the copy never touches them.

Issues nest as GitHub sub-issues, five levels deep. Each level has a label of the same name:

- Product (`product`): a product area, meaning a module or plugin, such as WhatsApp, POS or Agent Builder.
- Feature (`feature`): a user-visible capability, usually one minion-meta spec.
- Component (`component`): a screen, service or part of a feature.
- Task (`task`): one PR of about 400 changed lines. Split anything bigger.
- Subtask (`subtask`): one T-line from the spec's spec-kit `tasks.md`.

Project fields: Status, Level, Work type (Feature, Bug, Improvement, Refactor, Infra, Security, Data, Docs), Claimed by, Spec (the minion-meta spec path). Once the board workflows are on, closing an item or merging its PR moves it to Done and reopening it moves it to Todo; you still set Claimed, In progress, In review and Blocked yourself.

1. Before you write code for a spec, find its Task issue in the project by the Spec field (the minion-meta path) or title. Product, Feature and Component issues live in minion-meta; Task and Subtask issues live in the repo they change. If an issue is missing, run the copy from minion-meta (`node scripts/spec-sync.mjs --apply <spec file>`), which creates it, links it under its parent and sets its fields. Do not create spec issues by hand.
2. The copy sets Level, Work type and Spec. Set Level and Work type yourself only on an issue that has no spec, such as a bug report.
3. Claim the Task before you start. If its Status is Claimed, In progress or In review and Claimed by names someone else, do not start it: report the overlap to whoever started you. Otherwise set Claimed by to `<agent>/<workspace>/<dispatch id>`, then set Status to In progress.
4. Subtasks are the T-lines of the Task. The copy makes them sub-issues (`--subtasks`); otherwise they stay a checklist in the Task body. Close each Subtask issue when you finish it.
5. Put `Closes #<task>` in the PR body. Set Status to In review when the PR is ready. Set Blocked and comment the reason while you wait on something. Set Done and close the issue when the PR merges.
6. When a feature spans the hub and the gateway, its Feature and Component issues stay in minion-meta. Each Task issue sits in the repo its pull request changes.
7. `NikolasP98/minion_hub` is public, so its issues are public. Never put security weaknesses, customer or patient names, production hostnames or addresses, or credentials in a hub issue. Write every slice that targets the hub public-safe; the copy refuses one that is not. Track sensitive work as an issue in `NikolasP98/minion-ai` (private) and add it to the project.

```sh
REPO=<NikolasP98/minion_hub or NikolasP98/minion-ai> P=PVT_kwHOASsmI84BwPyf
# Read a Task's claim (one issue at a time: the board has more items than item-list returns)
gh api graphql -f r=${REPO#*/} -F n=<task number> -f query='query($r:String!,$n:Int!){repository(owner:"NikolasP98",name:$r){issue(number:$n){projectItems(first:5){nodes{project{number} status:fieldValueByName(name:"Status"){...on ProjectV2ItemFieldSingleSelectValue{name}} claimedBy:fieldValueByName(name:"Claimed by"){...on ProjectV2ItemFieldTextValue{text}}}}}}}' --jq '.data.repository.issue.projectItems.nodes[] | select(.project.number==3) | {status: .status.name, claimedBy: .claimedBy.text}'
# Claim a Task the copy created (item-add returns the existing board item)
URL=https://github.com/$REPO/issues/<task number>
ITEM=$(gh project item-add 3 --owner NikolasP98 --url $URL --format json --jq .id)
gh project item-edit --project-id $P --id $ITEM --field-id PVTF_lAHOASsmI84BwPyfzhuM2o4 --text "<agent>/<workspace>/<dispatch id>"
gh project item-edit --project-id $P --id $ITEM --field-id PVTSSF_lAHOASsmI84BwPyfzhuM2kc --single-select-option-id d64d2dd1 # Status: In progress
```

Field ids for `gh project item-edit` in project 3:

- Status `PVTSSF_lAHOASsmI84BwPyfzhuM2kc`: Todo `dec744e5`, Claimed `5783355b`, In progress `d64d2dd1`, In review `fd4da1e4`, Blocked `e3c4d923`, Done `aa4aeaca`
- Level `PVTSSF_lAHOASsmI84BwPyfzhuM2o0`: Product `5d1ea872`, Feature `297c74e7`, Component `e9319ee2`, Task `b390cf76`, Subtask `fb6f9390`
- Work type `PVTSSF_lAHOASsmI84BwPyfzhuNfms`: Feature `0d9a3fe1`, Bug `62f2b493`, Improvement `f26be07a`, Refactor `1978ef5d`, Infra `e8137dfd`, Security `2953b94c`, Data `2b9ab109`, Docs `f2dc2ec4`
- Claimed by `PVTF_lAHOASsmI84BwPyfzhuM2o4` (text), Spec `PVTF_lAHOASsmI84BwPyfzhuM2p0` (text)
