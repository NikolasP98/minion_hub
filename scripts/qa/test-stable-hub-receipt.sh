#!/usr/bin/env bash
# Exercises the exact Actions selector with a local Git history and mocked GitHub responses.
set -euo pipefail

workflow=${1:-.github/workflows/production-migration-compatibility.yml}
fixture=$(mktemp -d)
trap 'find "$fixture" -depth -delete' EXIT
mkdir "$fixture/bin" "$fixture/candidate"
export FIXTURE="$fixture"
export GITHUB_REPOSITORY=NikolasP98/minion_hub
export GITHUB_OUTPUT="$fixture/outputs" GITHUB_STEP_SUMMARY="$fixture/summary"

awk '
  /^        id: stable$/ { selector=1 }
  selector && /^        run: .*\|$/ { block=1; next }
  block && /^          / { print substr($0, 11); next }
  block && /^$/ { print; next }
  block { exit }
' "$workflow" > "$fixture/selector"
test -s "$fixture/selector"

cd "$fixture/candidate"
git init -q
commit() {
  git -c user.name=Fixture -c user.email=fixture@example.test -c commit.gpgsign=false \
    commit --allow-empty -qm "$1"
  git rev-parse HEAD
}
old_sha=$(commit historical)
new_sha=$(commit current)
git update-ref refs/remotes/origin/master "$new_sha"
mkdir -p scripts/qa
printf '#!/usr/bin/env bash\nexit 0\n' > scripts/qa/check-published-migrations.sh

cat > "$fixture/bin/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *'/deployments?environment=Production&'*) cat "$FIXTURE/legacy.json" ;;
  *'/deployments '*)
    [[ "$*" == *'environment=Production – minion-hub'* ]]
    jq -s . "$FIXTURE/current.json"
    ;;
  *'/deployments/101/statuses?'*) cat "$FIXTURE/legacy-status.json" ;;
  *'/deployments/202/statuses'*) jq -s . "$FIXTURE/current-status.json" ;;
  *) echo 'Unexpected GitHub request' >&2; exit 1 ;;
esac
MOCK
chmod +x "$fixture/bin/gh"
export PATH="$fixture/bin:$PATH"

environment='Production – minion-hub'
deployment() {
  jq -n --arg env "$1" --arg sha "$2" --argjson id "$3" --arg time "$4" '[{
    id:$id, sha:$sha, ref:$sha, environment:$env, original_environment:$env, task:"deploy",
    transient_environment:false, created_at:$time, creator:{login:"vercel[bot]",id:35613825}
  }]'
}
status() {
  jq -n --arg env "$1" --argjson id "$2" --arg state "$3" --arg time "$4" '[{
    id:$id, environment:$env, state:$state, created_at:$time, creator:{login:"vercel[bot]",id:35613825}
  }]'
}
deployment Production "$old_sha" 101 2026-12-20T07:21:26Z > "$fixture/legacy.json"
status Production 1001 success 2026-12-20T07:21:27Z > "$fixture/legacy-status.json"
deployment "$environment" "$new_sha" 202 2026-12-27T22:28:36Z > "$fixture/canonical.json"
status "$environment" 2002 success 2026-12-27T22:28:37Z > "$fixture/success.json"
deployment 'Production – other-project' "$old_sha" 303 2026-12-28T00:00:00Z > "$fixture/other.json"
jq -s 'add' "$fixture/legacy.json" "$fixture/canonical.json" "$fixture/other.json" > "$fixture/current.json"
cp "$fixture/success.json" "$fixture/current-status.json"

check() {
  : > "$GITHUB_OUTPUT"
  bash -e -o pipefail "$fixture/selector" > "$fixture/log" 2>&1
}
reject() {
  if check; then
    printf 'Expected selector failure for %s\n' "$1" >&2
    exit 1
  fi
  test ! -s "$GITHUB_OUTPUT"
  grep -F "$2" "$fixture/log"
}
if ! check; then
  cat "$fixture/log" >&2
  exit 1
fi
if ! grep -Fxq "sha=$new_sha" "$GITHUB_OUTPUT"; then
  echo 'Expected the newer canonical Hub deployment, but the selector returned another source.' >&2
  cat "$GITHUB_OUTPUT" >&2
  exit 1
fi
grep -Fx "receipt=202:2002:$new_sha" "$GITHUB_OUTPUT"
EXPECTED_RECEIPT="202:2002:$new_sha" check
EXPECTED_RECEIPT="202:2001:$new_sha" reject 'changed receipt' 'changed during qualification'

jq -s 'add' "$fixture/legacy.json" "$fixture/other.json" > "$fixture/current.json"
reject 'legacy and other project only' 'No unique current canonical Hub deployment'
cp "$fixture/canonical.json" "$fixture/current.json"
status "$environment" 2003 failure 2026-12-27T22:30:00Z > "$fixture/failed.json"
jq -s 'add' "$fixture/success.json" "$fixture/failed.json" > "$fixture/current-status.json"
reject 'failure after success' 'No current successful Vercel status'
jq '. + [.[0] | .id = 203]' "$fixture/canonical.json" > "$fixture/current.json"
reject 'ambiguous newest deployment' 'No unique current canonical Hub deployment'
cp "$fixture/canonical.json" "$fixture/current.json"
cp "$fixture/success.json" "$fixture/current-status.json"
git update-ref refs/remotes/origin/master "$old_sha"
reject 'deployment outside master history' 'release branch'
