#!/usr/bin/env bash
set -euo pipefail
umask 077
hub=$1
out=$2
deps=$3
fixture=$(mktemp -d /tmp/item127-pg.XXXXXX)
export TMPDIR="$fixture"
container=
locker=
cleanup() {
  if [[ -n "$locker" ]]; then kill "$locker" 2>/dev/null || true; wait "$locker" 2>/dev/null || true; fi
  if [[ -n "$container" ]]; then
    docker inspect --format '{{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}}' "$container" > "$out/recovery-e7543-container-state.log" || true
    docker logs --tail 40 "$container" > "$out/recovery-e7543-container.log" 2>&1 || true
    docker rm -f "$container" >/dev/null
  fi
  rm -rf -- "$fixture"
}
trap cleanup EXIT
mkdir -p "$fixture/scripts/qa" "$fixture/supabase/migrations"
cp "$hub"/scripts/{db-migrate.ts,db-migrate-core.ts,db-migration-versions.ts} "$fixture/scripts/"
cp "$hub"/scripts/qa/{replay-candidate-migrations.ts,qa-database-guard.ts} "$fixture/scripts/qa/"
ln -s "$deps" "$fixture/node_modules"
cp "$hub/scripts/qa/item127-hosted/reviewed-replay.sh" "$fixture/workflow-replay.sh"
secret=$(openssl rand -hex 20)
printf 'POSTGRES_PASSWORD=%s\n' "$secret" > "$fixture/docker.env"
port=$(python3 - <<'PORT'
import socket
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    print(sock.getsockname()[1])
PORT
)
container=$(docker run -d --pull never --memory=640m --cpus=1 --network host \
  --env-file "$fixture/docker.env" --tmpfs /var/lib/postgresql/data:rw,size=192m \
  "$POSTGRES_FIXTURE_IMAGE" -c listen_addresses=127.0.0.1 -p "$port")
printf 'SUPABASE_DB_URL=postgres://postgres:%s@127.0.0.1:%s/postgres\n' "$secret" "$port" > "$fixture/.env.qa"
printf 'PGHOST=127.0.0.1\nPGDATABASE=postgres\nPGUSER=postgres\nPGPORT=%s\nPGPASSWORD=%s\n' "$port" "$secret" > "$fixture/libpq.env"
unset secret
set -a
source "$fixture/libpq.env"
set +a
for attempt in {1..120}; do
  if psql -XqAt -c 'select 1' >/dev/null 2>&1; then break; fi
  sleep 0.25
done
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
COMMENT ON DATABASE postgres IS 'minion-hub-qa:v1';
CREATE TABLE public.hub_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.qa_recovery (id integer PRIMARY KEY);
INSERT INTO public.qa_recovery VALUES (1);
SQL
cd "$fixture"
git init -q
fixture_commit() {
  git -c user.name='Synthetic QA fixture' -c user.email=fixture@example.invalid -c commit.gpgsign=false commit -qm "$1" --allow-empty
}
fixture_commit base
base=$(git rev-parse HEAD)
unset SUPABASE_DB_URL PGHOST PGDATABASE PGUSER PGPORT PGPASSWORD
case_step() {
  local name=$1
  local output="$out/recovery-e7543-$name.output"
  local log="$out/recovery-e7543-$name.log"
  local result=0
  : > "$output"
  GITHUB_OUTPUT="$output" bash -eo pipefail ./workflow-replay.sh > "$log" 2>&1 || result=$?
  printf '%s\t%s\t%s\n' "$name" "$result" "$(cat "$output")"
  return "$result"
}
cat > supabase/migrations/20990101000001_required.sql <<'SQL'
ALTER TABLE public.qa_recovery ADD COLUMN incompatible_column integer NOT NULL;
SQL
git add supabase/migrations/
fixture_commit incompatible
if case_step incompatible; then echo 'Expected incompatible candidate to fail' >&2; exit 1; fi
grep -qx 'HUB_QA_MIGRATION_SQLSTATE=23502' "$out/recovery-e7543-incompatible.log"
grep -qx 'sqlstate=23502' "$out/recovery-e7543-incompatible.output"
if grep -Eqi 'incompatible_column|null value|alter table|failing row' "$out/recovery-e7543-incompatible.log"; then
  echo 'Typed failure exposed raw PostgreSQL error details' >&2; exit 1
fi
git reset -q --hard "$base"
mkdir -p supabase/migrations
cat > supabase/migrations/20990101000002_lock.sql <<'SQL'
LOCK TABLE public.qa_recovery IN ACCESS EXCLUSIVE MODE NOWAIT;
ALTER TABLE public.qa_recovery ADD COLUMN compatible_column integer;
SQL
git add supabase/migrations/
fixture_commit transient
set -a
source "$fixture/libpq.env"
set +a
PGAPPNAME=item127_recovery_locker psql -Xq -v ON_ERROR_STOP=1 > "$fixture/locker.log" 2>&1 <<'SQL' &
BEGIN;
LOCK TABLE public.qa_recovery IN ACCESS SHARE MODE;
SELECT pg_sleep(60);
SQL
locker=$!
for attempt in {1..40}; do
  lock_acquired=$(psql -XqAt -v ON_ERROR_STOP=1 -c "select count(*) from pg_locks join pg_stat_activity using (pid) where application_name='item127_recovery_locker' and relation='public.qa_recovery'::regclass and granted")
  [[ "$lock_acquired" = 1 ]] && break
  sleep 0.15
done
test "$lock_acquired" = 1
if case_step transient; then echo 'Expected unavailable lock to fail' >&2; exit 1; fi
grep -qx 'HUB_QA_MIGRATION_SQLSTATE=55P03' "$out/recovery-e7543-transient.log"
grep -qx 'sqlstate=55P03' "$out/recovery-e7543-transient.output"
test "$(psql -XqAt -c 'select count(*) from public.hub_migrations')" = 0
psql -XqAt -c "select pg_terminate_backend(pid) from pg_stat_activity where application_name='item127_recovery_locker'" >/dev/null
wait "$locker" || true
locker=
case_step retry
grep -qx 'Verified replay receipts for 1 added migration(s).' "$out/recovery-e7543-retry.log"
test "$(psql -XqAt -c 'select version from public.hub_migrations')" = 20990101000002
test "$(psql -XqAt -c "select column_name from information_schema.columns where table_name='qa_recovery' and column_name='compatible_column'")" = compatible_column
echo 'PostgreSQL transaction rollback and same-candidate retry assertions passed.'
