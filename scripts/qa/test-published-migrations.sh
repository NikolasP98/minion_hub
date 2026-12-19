#!/usr/bin/env bash
set -euo pipefail

check=$(realpath "${1:-$(dirname "$0")/check-published-migrations.sh}")
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd "$fixture"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_AUTHOR_NAME=Fixture GIT_AUTHOR_EMAIL=fixture@example.test
export GIT_COMMITTER_NAME=Fixture GIT_COMMITTER_EMAIL=fixture@example.test
git init --quiet

snapshot() {
  local message=$1
  shift
  git add -A
  git commit-tree "$(git write-tree)" -m "$message" "$@"
}

merge_candidate() {
  local pr_head
  pr_head=$(snapshot 'PR source' -p "$stable")
  git update-ref HEAD "$(snapshot 'PR test merge' -p "$base" -p "$pr_head")"
}

expect_rejected() {
  local protected=$1 file=$2 output status=0
  output=$(bash "$check" "$stable" 2>&1) || status=$?
  if [[ "$status" != 1 || "$output" != *"$protected"* || "$output" != *"$file"* ]]; then
    printf 'Expected rejection of %s against %s, got status %s\n%s\n' \
      "$file" "$protected" "$status" "$output" >&2
    exit 1
  fi
}

dir=supabase/migrations
mkdir -p "$dir"
printf 'select 1;\n' > "$dir/20261201000000_stable.sql"
stable=$(snapshot 'Last successful deployment')
base_only="$dir/20261202000000_already_in_base.sql"
printf 'select 2;\n' > "$base_only"
base=$(snapshot 'Newer PR base whose deployment failed after migration' -p "$stable")

printf 'select 3;\n' > "$base_only"
merge_candidate
expect_rejected "$base" "$base_only"
printf 'Passed: older deployment cannot hide an edit to a PR base migration.\n'

printf 'select 2;\n' > "$base_only"
mv -- "$base_only" "$dir/20261202000000_renamed.sql"
merge_candidate
expect_rejected "$base" "$base_only"
mv -- "$dir/20261202000000_renamed.sql" "$base_only"
printf 'Passed: renaming an existing migration counts as removing its original path.\n'

stable_only="$dir/20261203000000_already_in_production.sql"
printf 'select 4;\n' > "$stable_only"
stable=$(snapshot 'Separate successful deployment containing another migration' -p "$stable")
unlink "$stable_only"
merge_candidate
expect_rejected "$stable" "$stable_only"
printf 'Passed: protected migrations also include the selected stable production tree.\n'

printf 'select 4;\n' > "$stable_only"
printf 'select 5;\n' > "$dir/20261204000000_new.sql"
merge_candidate
bash "$check" "$stable"
printf 'Passed: a genuinely new migration is allowed.\n'
