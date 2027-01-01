log=$(mktemp)
if bun --no-env-file --env-file=.env.qa scripts/qa/replay-candidate-migrations.ts > "$log" 2>&1; then
  cat "$log"
else
  cat "$log"
  mapfile -t sqlstates < <(sed -nE 's/^HUB_QA_MIGRATION_SQLSTATE=([0-9A-Z]{5})$/\1/p' "$log")
  if (( ${#sqlstates[@]} == 1 )); then
    printf 'sqlstate=%s\n' "${sqlstates[0]}" >> "$GITHUB_OUTPUT"
  fi
  exit 1
fi
