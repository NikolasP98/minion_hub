#!/usr/bin/env bash
# Run from the candidate checkout at GitHub's synthetic PR merge commit.
set -euo pipefail

stable=${1:?Pass the selected stable production commit}
base=$(git rev-parse HEAD^1)

# A release build can record migrations and then fail to deploy. The ledger
# keys by version, so protect both trees even when the successful build is older.
for protected in "$base" "$stable"; do
  changed=$(git diff --no-renames --name-only --diff-filter=DMT "$protected" HEAD \
    -- ':(glob)supabase/migrations/*.sql')
  if [[ -n "$changed" ]]; then
    printf 'Published migrations in %s must be preserved. Add a new migration instead:\n' \
      "$protected" >&2
    printf '%s\n' "$changed" >&2
    exit 1
  fi
done
printf 'Published migrations preserved against PR base %s and stable source %s.\n' \
  "$base" "$stable"
