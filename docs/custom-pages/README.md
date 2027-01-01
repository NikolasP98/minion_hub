# Custom pages P1

This additive draft implements blank pages and agent proposals in Organization → Custom pages. It does not retire /sandbox or modify the legacy element/MCP contracts. The review-only SQL is outside the migration runner. Preview builds leave the entry and endpoints disabled by default. The deployment switch, PUBLIC_CUSTOM_PAGES_ENABLED, must stay off until schema activation is separately approved and qualified.

## Runtime

- Page creation writes an empty org-owned document at revision 1. UUIDs are globally unique, but a lookup or update always requires the current org. Apply advances the saved revision only when the base revision still matches. Existing component IDs and kinds stay fixed, independent of labels and order.
- The mounted ordinary assistant registers custom_pages.inspect and custom_pages.stage. Stage can validate and propose without persisting. The user must apply the preview. A revoked or superseded turn cannot stage its late result. Preview has different, generated sample rows and cannot execute a server action.
- The Select value stays local to one mounted page. The Table selects rows using the named component address and its declared filter column. A trusted Button press invokes a persisted dataset.read bound to a Table. The handler resolves the exact page/version in the current tenant and passes the viewer's own context to the existing dataset compiler and policy checks. No custom code, destination, SQL, credential or backend mutation is accepted in P1.
- This is an initial capability slice, not a permanent limit on typed business logic or domain actions. The canonical dataset guard checks the initial `settings:manage` grant without requiring a second settings grant. This matches the old builder's scope and does not settle the long-term audience. If the feature is off, routes return 404 before page storage. If enabled without the table, routes report 503 rather than inventing an empty page or successful write.

## Qualification

The unit tests exercise handlers and the query compiler with synthetic transactions. The loopback browser fixture drives the actual Hub editor, shared controls and accepted-run dispatcher with a synthetic response and an in-memory command transport.

The separate native suite uses the supported QA baseline and normal migration runner in a **dedicated disposable PostgreSQL database**, not the shared QA instance. After bootstrapping the separate database, set its database comment to `minion-item96-native:v1`. Pass its explicit loopback application URL in `ITEM96_TEST_DB_URL`, as the normal `postgres` application login, and run:

```sh
REQUIRE_CUSTOM_PAGES_POSTGRES=1 bun run vitest run --config vitest.custom-pages-postgres.config.ts
```

The suite resets its review-only table, seeds synthetic users and datasets and uses the real `app_ledger` role and PostgreSQL transactions. It injects the verified request identity and composes fresh capabilities from database rows. It does not issue GoTrue sessions or call a model.

For the published PR's page conformance sweep, only the isolated QA dev server enables the draft. The sweep sets `MINION_QA_CUSTOM_PAGES_CAPTURE=1` for the guarded UI-audit seed on the marked QA database. The detail fixture is a persisted blank revision and uses the same insert as the native suite. The production-format build and preview run with the deployment flag unchanged. To capture these pages on a local disposable QA server, set that same seed opt-in for the sweep and the public flag for that server process only.

For the independent loopback editor fixture:

```sh
bun run i18n:compile
bunx --no-install vite --config tests/fixtures/custom-pages/vite.config.ts
```

With the headless Browser Harness available, run from the Hub root.

```sh
BU_NAME=minion-item96-proof BU_CDP_URL=http://127.0.0.1:9223 \
  ITEM96_PROOF=/tmp/minion-item96-proof \
  browser-harness < tests/fixtures/custom-pages/verify.py
```

## Next decisions

Activate and qualify the schema through the normal migration/seed pipeline after separate approval. Retire the old browser route only after the compatibility choice described in minion-meta spec 164. Add richer client ports and server action adapters through the same spec's scoped follow-ups.
