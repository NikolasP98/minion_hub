# Hub local QA stack

A private, time-boxed copy of the Hub — real Supabase auth, real Postgres on
the production schema, fully seeded — for testing UI features and database
interactions without touching production. Spec:
`specs/2026-09-16-hub-local-qa-stack-spec.md`.

## Prerequisites

- Docker (the current user must be in the `docker` group, or run these
  scripts with equivalent access).
- `bun` installed on the host (the QA app runs _inside_ a container, but the
  lifecycle scripts run on the host with `bun scripts/qa/*.ts`).
- Network access to run `npx --yes supabase@2.101.0 …` (pinned CLI version).
- A committed baseline at `supabase/qa/baseline/` (owner-run via
  `bun run qa:snapshot --confirm-prod-read`; see spec §3).
- Enough free RAM for the lean Supabase set (~1 GB) plus the app dev server
  (~1.5 GB, capped by `NODE_OPTIONS=--max-old-space-size=2048`). Check `free
-h` before starting — on a tight host, stop other containers first.

## Commands

| Command                                              | Does                                                                                                                                            |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run qa:up [--ttl 2h] [--no-seed] [--fresh]`     | Starts (or reuses) Supabase, bootstraps the DB, seeds, writes `.env.qa`, starts the app container, arms the TTL.                                |
| `bun run dev:local [--ttl 2h] [--no-seed] [--fresh]` | Same backend bring-up as `qa:up`, but runs the Vite dev server on the **host** (hot reload) instead of in a container — see "Day-to-day" below. |
| `bun run qa:down [--volumes]`                        | Disarms the TTL, stops the app container and Supabase. Keeps data volumes unless `--volumes`.                                                   |
| `bun run qa:reset`                                   | Drops and recreates the `public` schema, re-bootstraps and re-seeds in place. Use after pulling a branch with new migrations.                   |
| `bun run qa:status`                                  | Containers, pending-migration count, TTL remaining, app health probe.                                                                           |
| `bun run qa:extend [--ttl 1h]`                       | Re-arms the TTL from now (default 2h).                                                                                                          |
| `bun run qa:env`                                     | Regenerates `.env.qa` from the running Supabase stack (`qa:up` calls this automatically).                                                       |

## Day-to-day: `bun run dev:local` (and `minion run hub`)

For daily development, `bun run dev:local` gives the containerized, seeded
QA backend (same as `qa:up`) with the SvelteKit dev server running on the
**host** instead of in the `hub-qa` container, so you get normal Vite hot
reload. It reuses the exact same bring-up steps as `qa:up` (loopback guard →
`supabase start` if needed → db-bootstrap → seed → write `.env.qa`) — the
two scripts share `scripts/qa/backend.ts` so they can't drift — then:

- Stops the `qa:up` app container if one is already holding `:5199` (Supabase
  itself is left running; it may be shared with another checkout).
- Arms the TTL exactly like `qa:up` (Supabase teardown only — the TTL never
  touches the host dev server).
- Runs `vite dev --port 5199 --strictPort --host 127.0.0.1` in the
  foreground with `.env.qa`'s values forced into the child process's
  environment, so they always win over a developer's `.env.local` (Vite
  loads `.env.local` unconditionally, and both Bun's own env loading and
  SvelteKit's `loadEnv()` give an already-set `process.env` entry priority
  over anything parsed from a file — see `scripts/qa/dev.ts` for the exact
  mechanism). The startup banner prints the resolved Supabase host and
  **refuses to start** (throws, does not fall back) unless it's loopback —
  this is the one guard in the pipeline that's actually fail-closed, because
  a wrong Supabase host means the DB connection itself is wrong, not just an
  optional outbound service. See "Never-prod guards" below for how the
  Supabase/Turso and outbound-service keys are handled (ignored, not
  refused).

Ctrl-C stops only the dev server — Supabase and its TTL timer are separate
processes and keep running. `--ttl`, `--no-seed`, `--fresh` all pass through
to the same shared bring-up as `qa:up`.

The Minion CLI wraps this as `minion run hub` (see the meta-repo's
`@minion-stack/cli`); `minion run hub --prd` runs `bun run dev` instead.

`bun run dev` (and `vite preview`, and Playwright's own `vite dev`) refuses to
start when `SUPABASE_DB_URL`, `PUBLIC_SUPABASE_URL` or `TURSO_DB_URL` resolves
to a host off this machine. Set `HUB_DB_TARGET=prod` to run against
production on purpose (owner's OK only); the server then prints a warning
naming each production endpoint. Unit tests drop such values before they run.
See `scripts/qa/db-target.ts`.

## Ports

Offset from the meta-repo's own local stack (54321–54324) so both can run at
once:

| Service                                       | Port              |
| --------------------------------------------- | ----------------- |
| Supabase API (GoTrue/PostgREST/Kong)          | `127.0.0.1:54421` |
| Postgres                                      | `127.0.0.1:54422` |
| Hub app (vite dev, in the `hub-qa` container) | `127.0.0.1:5199`  |

## Personas

`scripts/qa/seed/env.ts` writes `.env.qa.local` (mode `600`, gitignored):
`QA_<PERSONA>_EMAIL` / `QA_<PERSONA>_PASSWORD` pairs for every
`tenancy.user.*` seed fixture, plus `E2E_OWNER_*` / `E2E_MANAGER_*` /
`E2E_MEMBER_*` / `E2E_RESTRICTED_*` aliases that `tests/e2e/ui-audit/personas.ts`
already reads. `qa:up` prints this table after it finishes; `cat .env.qa.local`
any time after a seed run.

## DEV backend mode and the user switcher

Whenever the app's Supabase connection points at loopback (both
`PUBLIC_SUPABASE_URL` and `SUPABASE_DB_URL` — see
[`src/server/dev-backend.ts`](../src/server/dev-backend.ts)'s `isDevBackend`,
which is what `qa:up`'s app container always satisfies), `locals.backend` is
`'dev'` and two DEV-only endpoints exist; against any hosted/production
target they both 404:

- `GET /api/dev/users` — every user in the DEV database (seeded personas plus
  anyone created during the session), grouped by org and role.
- `POST /api/dev/switch-user { userId }` — mints a real, password-less GoTrue
  session for that user (no re-login) and clears `active_org` so they land on
  their own first org.

```bash
curl -s http://127.0.0.1:5199/api/dev/users | jq '.users[] | {id, email}'
curl -s -X POST http://127.0.0.1:5199/api/dev/switch-user \
  -H 'content-type: application/json' -H "origin: http://127.0.0.1:5199" \
  -b cookies.txt -c cookies.txt \
  -d '{"userId":"<id from the listing above>"}'
```

Both endpoints require an authenticated caller; the POST requires the same
origin and creates a GoTrue session for the selected test account. In the local
UI, open **DEV → Switch QA account…** in the desktop sidebar or mobile topbar.
The control is also available in the collapsed sidebar and is hidden during
role simulation.

To retain an Owner/Admin identity while testing a role, use **avatar → Simulate
a role… → select a role → Apply role**. Active simulation shows a frame around
all four viewport edges, and the avatar entry becomes **Finish simulation**.
Switching QA accounts changes the signed-in identity; role simulation retains it.

## Never-prod guards

- `scripts/qa/qa-database-guard.ts` refuses any Postgres URL that isn't
  loopback on the QA stack's fixed port (54422) unless `--allow-port` is
  passed deliberately. This one guard is fail-closed (throws); everything
  below it is fail-safe by **ignoring** the inherited value, not by refusing
  to start.
- `qa:up` and `dev:local` **ignore** (silently override, never refuse) two
  groups of inherited variables — both leak the same way: Bun auto-loads the
  checkout's `.env`/`.env.local` into the script, and the `minion` CLI's
  Infisical merge does the same, so on a machine also set up for `--prd`
  these arrive pointing at production/real services before any QA step runs:
  - **Backend/DB** (`scripts/qa/backend.ts`'s `BACKEND_ENV_KEYS`):
    `SUPABASE_DB_URL`, `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`,
    `SUPABASE_SERVICE_ROLE_KEY`, `TURSO_DB_URL`, `TURSO_DB_AUTH_TOKEN`.
  - **Outbound services** (`OUTBOUND_SERVICE_ENV_KEYS` in the same file —
    read it for the exact, maintained list): blob storage (`B2_*`/`STORAGE_*`),
    Resend (`RESEND_*`), Meta OAuth (`META_*`), `GITHUB_TOKEN`, LLM providers
    (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`),
    `SENTRY_DSN`, SUNAT/SUSII test credentials, and the gateway-broadcast
    token/URL aliases. Without this, seeded-persona uploads would land in the
    real B2 bucket, invitations would send through the real Resend domain,
    etc.

  Both groups are dropped from the script's own environment before any step
  runs (the startup log names each dropped variable — host only for `_URL`
  keys, never a credential value) **and** `scripts/qa/env.ts` writes every
  outbound-service key into `.env.qa` as an explicit empty stub (`KEY=`, not
  omitted) so a re-load from disk inside the spawned dev-server process can
  never refill them — see that file's `buildEnvQa` for why an omitted key
  isn't enough. Every step and the dev server then resolve the local stack
  (and no-op/clearly-disabled outbound clients) from `.env.qa`.

- The Supabase project id `minion-hub-qa` is local-only. **Never run
  `supabase link` or `supabase config push`/`db push` against it.**
- A `.env.local` that points at production is therefore harmless to these
  scripts; it is only _used_ by `qa:snapshot`, which opens a read-only
  transaction.

## The pairing rule (spec §6)

Any PR touching `supabase/migrations/*.sql` must also touch
`scripts/qa/seed/**` or `supabase/qa/baseline/**`, or carry the
`seed-unaffected` label with a one-line reason in the PR body. Enforced in CI
by `scripts/qa/check-migration-seed-pairing.ts` (S4). If your migration adds
a table or column that QA fixtures should exercise, add the corresponding
`scripts/qa/seed/matrix.ts` entries in the same PR.

## Networking: why `network_mode: host`

The app container (`docker-compose.qa.yml`) runs with `network_mode: host`
instead of joining the Supabase project's Docker network. Both Supabase
clients in this codebase —
[`src/lib/supabase/client.ts`](../src/lib/supabase/client.ts) (browser) and
[`src/server/supabase.ts`](../src/server/supabase.ts) (server) — read the
same `PUBLIC_SUPABASE_URL`; there is no server-only URL variable to point at
an in-network Kong hostname. Host networking makes the container see
`127.0.0.1:54421`/`54422` exactly as the browser and the CLI do, so one URL
works everywhere with no code change. This is Linux-only (matches the host
this spec targets); it will not behave the same under Docker Desktop on
macOS/Windows.

## Gateway mode: `bun run dev:local --gateway`

Spec: meta-repo `specs/011-dev-local-gateway-mode/`.

Without this flag the floating assistant is **offline** on a local dev server, by design: the
QA pipeline blanks every outbound-service credential (`scripts/qa/env.ts`), the five gateway
names included, and the Postgres `gateway` table the dashboard reads its host list from is
empty. There is nothing to connect to.

`--gateway` adds a real Minion gateway to the stack:

```bash
bun run dev:local --gateway
```

What it does, in order:

1. Mints (or reuses) a per-stack gateway token in `.qa/gateway-token` (mode 600, gitignored).
2. Starts the published gateway image as the `minion-gateway` service of the **same** `hub-qa`
   compose project, behind compose profile `gateway` — so the default path cannot start it, and
   the shared Supabase containers are never reset (another checkout may be using them).
   Override the image with `MINION_GATEWAY_IMAGE=…` (e.g. a local build).
3. Pre-writes `data/qa/gateway/minion.json` — the image's own default config plus
   `gateway.hubMetrics`, which is the only way the gateway learns to call this dev server back
   (it reads no hub URL from its environment).
4. Writes `.env.qa` with the five gateway names **resolved** instead of blank.
5. Runs `scripts/qa/gateway-bootstrap.ts`: one `gateway` row for the QA business org
   (channel `dev`, `ws://127.0.0.1:18789`, token sealed with the stack `ENCRYPTION_KEY` exactly
   as a production row is), a `user_gateway` link per persona, every persona's
   `personal_agents` row pointed at it, and the agents created on the gateway itself.
6. Refuses to start if the resolved gateway URL is not loopback — same guard as the Supabase URL.

`bun run qa:status` reports the gateway's health alongside the app's.

### The one secret boundary

**`--gateway` is the only place a developer-held secret enters the QA stack.** The model
provider keys (`ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`) are read out of your own environment —
`.env.local`, `.env`, or the shell — _before_ the QA pipeline scrubs them, and handed **only** to
the gateway container (via `.env.qa.gateway`, mode 600, gitignored). `.env.qa` still writes them
empty, so the hub process itself stays keyless. Nothing else in `OUTBOUND_SERVICE_ENV_KEYS` is
un-blanked. Never put a production key anywhere else in this stack.

The stack writes three secret-bearing files, all owner-only (`0600`) and gitignored:
`.qa/gateway-token` (the shared secret), `.env.qa.gateway` (that secret plus your provider
keys, for the container), and `data/qa/gateway/minion.json` (that secret again, in
`gateway.hubMetrics.apiKey`). The last one has to hold it: the gateway reads
`hubUrl`/`apiKey`/`serverId` from its config file and has no environment fallback for them.
The state dir `data/qa/gateway/` is `0700` for the same reason.

Without a provider key the stack still starts and the assistant still connects — only its
replies fail, with `Embedded agent failed before reply: No API key found for provider
"anthropic"` in `docker compose -f docker-compose.qa.yml logs minion-gateway`. The gateway's
default model alias is an Anthropic one and does **not** fall back to OpenRouter, so
`ANTHROPIC_API_KEY` is the one that makes replies work.

### Known limits

- One gateway, one organization (the seeded QA business org), channel `dev`.
- No channel extensions (Telegram, WhatsApp, …), no voice, no telephony — the local gateway
  serves the dashboard's assistant only.
- Gateway mode renames each persona's `personal_agents.agent_id` from `qa_<hex>` to
  `personal-<hex>`: the gateway gates its hub-module tools on that prefix
  (`minion/src/agents/tools/hub/hub-common.ts`), so without the rename the local assistant can
  chat but cannot read your CRM, POS or stock. Default-mode fixtures are untouched; a test that
  hardcodes a `qa_`-prefixed agent id would fail against a gateway-mode stack.
- `qa:up --gateway` (the fully containerized mode) is **not** wired — only `dev:local`.
- Linux-only, like the rest of this stack (`network_mode: host`).
- The gateway's own state lives in `data/qa/gateway/` and is disposable. Delete it and re-run to
  start from a clean gateway; delete `.qa/gateway-token` as well to mint a new secret.

## Troubleshooting

- **Memory watchdog / OOM**: the app container is capped at `mem_limit: 3g`
  with `NODE_OPTIONS=--max-old-space-size=2048`. If the host is tight on RAM,
  stop other containers or `qa:down` other QA stacks before `qa:up`.
- **Port clash with the meta stack (54321-54324)**: this stack uses
  54421/54422/5199 specifically to avoid it. If you still see a clash, check
  for a leftover `supabase_*_minion-hub-qa` container: `docker ps -a | grep
minion-hub-qa`.
- **Stale volumes / weird migration state**: `bun run qa:up --fresh` stops
  the stack and drops volumes before starting clean.
- **`qa:up` hangs on `docker compose up -d --wait`**: the healthcheck hits
  `http://127.0.0.1:5199/en/login`; check container logs with `docker compose
-f docker-compose.qa.yml logs -f hub` — a common cause is Supabase not yet
  healthy when the app tries its first request.
- **TTL didn't fire**: `bun run qa:status` shows which lane armed it
  (`systemd` or `fallback`). On a host without a user systemd instance the
  fallback is a detached `sleep`, tracked in `.qa/ttl.pid` /
  `.qa/ttl.deadline` — check the PID is still alive with `ps -p $(cat
.qa/ttl.pid)`.
- **Decryption errors on rows sealed with `ENCRYPTION_KEY`**: `qa:env`
  persists the key at `.qa/encryption-key` and reuses it on every re-run so
  previously seeded encrypted rows stay readable across `qa:up`/`qa:reset`.
  Delete that file (and re-seed) only if you intend to invalidate old sealed
  rows.
