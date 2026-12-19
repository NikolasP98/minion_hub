#!/usr/bin/env bash
# Run from the stable Hub checkout after building with the disposable QA environment.
set -euo pipefail

export E2E_BASE_URL=http://127.0.0.1:5201
# shellcheck disable=SC2016
env -i PATH="$PATH" node --env-file=.env --input-type=module -e '
  import assert from "node:assert/strict";
  for (const key of ["SUPABASE_DB_URL", "PUBLIC_SUPABASE_URL"]) {
    const value = process.env[key];
    assert(URL.canParse(value) && new URL(value).hostname === "127.0.0.1",
      `${key} must use the disposable loopback stack`);
  }
  assert(process.env.TURSO_DB_URL?.startsWith("file:./data/qa/"), "Expected the local QA libsql file");
'
log=$(mktemp)
env -i PATH="$PATH" node --env-file=.env node_modules/vite/bin/vite.js preview \
  --host 127.0.0.1 --port 5201 --strictPort >"$log" 2>&1 &
preview_pid=$!
# shellcheck disable=SC2329
cleanup() {
  status=$1
  kill "$preview_pid" 2>/dev/null || true
  wait "$preview_pid" 2>/dev/null || true
  if (( status != 0 )); then tail -n 100 "$log" >&2; fi
  rm -f "$log"
}
trap 'cleanup "$?"' EXIT

for _ in $(seq 1 60); do
  kill -0 "$preview_pid"
  if curl -fsS --max-time 2 -o /dev/null "$E2E_BASE_URL/en/login" 2>/dev/null; then
    bun scripts/qa/custom-properties-smoke.ts
    exit 0
  fi
  sleep 2
done
echo 'The stable Hub production preview did not become ready.' >&2
exit 1
