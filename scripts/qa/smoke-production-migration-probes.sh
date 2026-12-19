#!/usr/bin/env bash
# Run from the candidate checkout after the real candidate smoke succeeds.
set -euo pipefail

stable=$(realpath "${1:?Pass the built stable Hub checkout}")
smoke="$PWD/scripts/qa/smoke-production-migrations.sh"
bun --no-env-file -e '
  import assert from "node:assert/strict";
  import { validateQaDatabaseUrl } from "./scripts/qa/qa-database-guard";
  const url = validateQaDatabaseUrl(process.env.SUPABASE_DB_URL, { allowPort: true });
  assert(url.hostname === "127.0.0.1" && url.pathname === "/postgres" && !url.search && !url.hash,
    "Use the disposable Supabase PostgreSQL URL without connection overrides");
'
qa_sql() { env -i PATH="$PATH" psql "$SUPABASE_DB_URL" -XAt -v ON_ERROR_STOP=1 "$@"; }
marker=$(qa_sql -c \
  "select shobj_description(oid, 'pg_database') from pg_database where datname = current_database()")
if [[ "$marker" != 'minion-hub-qa:v1' ]]; then
  echo 'The migration probes require a bootstrapped disposable Hub database.' >&2
  exit 1
fi

files=()
# shellcheck disable=SC2329
cleanup() { rm -f -- "${files[@]}"; }
trap cleanup EXIT

apply_probe() {
  local version=$1 migration applied query
  shift
  query="select version from public.hub_migrations where version = '$version'"
  applied=$(qa_sql -c "$query")
  if [[ -n "$applied" ]]; then
    echo "Probe migration $version is already in the ledger. Start a fresh disposable database." >&2
    exit 1
  fi
  migration=$(mktemp "supabase/migrations/${version}_qa_compat_XXXXXX.sql")
  files+=("$migration")
  printf '%s\n' "$@" > "$migration"
  FORCE_DB_MIGRATE=1 bun --no-env-file scripts/db-migrate.ts
  applied=$(qa_sql -c "$query")
  [[ "$applied" == "$version" ]]
  echo "Probe migration $version recorded in the disposable ledger."
}

apply_probe 20990101010000 \
  'ALTER TABLE public.app_table_properties ADD COLUMN qa_compat_optional text;'
(cd "$stable" && bash "$smoke")

apply_probe 20990101020000 \
  "ALTER TABLE public.app_table_properties ADD COLUMN qa_compat_required text NOT NULL DEFAULT 'seed-backfill';" \
  'ALTER TABLE public.app_table_properties ALTER COLUMN qa_compat_required DROP DEFAULT;'

log=$(mktemp)
files+=("$log")
if (cd "$stable" && bash "$smoke") > "$log" 2>&1; then
  echo 'The incompatible probe unexpectedly passed the stable Hub smoke.' >&2
  exit 1
fi
if ! grep -F 'AssertionError: POST /api/tables/properties:' "$log" ||
    ! grep -F 'actual: 500,' "$log" ||
    ! grep -F "code: '23502'," "$log" ||
    ! grep -F "column_name: 'qa_compat_required'," "$log"; then
  cat "$log" >&2
  echo 'The incompatible probe failed before producing the expected constraint error.' >&2
  exit 1
fi
echo 'The stable Hub accepted the compatible migration and rejected the incompatible migration.'
