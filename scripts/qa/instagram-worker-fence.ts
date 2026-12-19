import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';
import { INSTAGRAM_ALPHA, INSTAGRAM_BETA } from './seed/instagram-preferences';

const url = new URL(process.env.SUPABASE_DB_URL ?? '');
const target = process.env.SPEC202_OLD_WORKER_ENV;
assert(target, 'Provide an ignored output file for the old worker credentials');
assert.equal(url.protocol, 'postgresql:');
assert.equal(url.host, '127.0.0.1:54522');
assert.equal(url.pathname, '/postgres');
const oldRole = 'spec202_pre_guard_worker';
const secret = randomBytes(32).toString('hex');
const admin = postgres(url.href);

try {
  await admin.begin(async (tx) => {
    const [marker] = await tx<{ marker: string }[]>`
      select shobj_description(oid, 'pg_database') as marker from pg_database
      where datname = current_database()
    `;
    assert.equal(marker?.marker, 'minion-hub-qa:v1');
    const records = await tx`
      select org_id from hub_instagram_preferences where org_id in (${INSTAGRAM_ALPHA}, ${INSTAGRAM_BETA})
    `;
    assert.equal(records.length, 2, 'The isolated cohort must already be provisioned');

    // Preserve this isolated Supabase stack's service logins when removing
    // PUBLIC's implicit CONNECT. The pre-guard worker receives a distinct login.
    const currentLogins = await tx<{ rolname: string }[]>`
      select rolname from pg_roles
      where rolcanlogin
        and rolname <> ${oldRole}
        and has_database_privilege(rolname, current_database(), 'CONNECT')
    `;
    for (const { rolname } of currentLogins) {
      await tx`grant connect on database postgres to ${tx(rolname)}`;
    }
    await tx`revoke connect on database postgres from public`;
    const [existing] = await tx<
      { rolsuper: boolean; rolbypassrls: boolean }[]
    >`select rolsuper, rolbypassrls from pg_roles where rolname = ${oldRole}`;
    if (existing) assert(!existing.rolsuper && !existing.rolbypassrls);
    if (!existing) await tx`create role ${tx(oldRole)} noinherit nocreatedb nocreaterole`;
    // PostgreSQL utility statements do not accept bind parameters in PASSWORD.
    // The generated secret consists solely of hex digits.
    await tx.unsafe(`alter role ${oldRole} login password '${secret}'`);
    await tx`revoke connect on database postgres from ${tx(oldRole)}`;
    const [result] = await tx<{ access: boolean }[]>`
      select has_database_privilege(${oldRole}, current_database(), 'CONNECT') as access
    `;
    assert.equal(result?.access, false);
  });
  const source = readFileSync(process.env.SPEC202_WORKER_BASE_ENV ?? '', 'utf8');
  url.username = oldRole;
  url.password = secret;
  const probe = new URL(url.href);
  probe.pathname = '/template1';
  const control = postgres(probe.href);
  try {
    const [login] = await control`select current_user as role, current_database() as database`;
    assert.deepEqual(login, { role: oldRole, database: 'template1' });
  } finally {
    await control.end();
  }
  const old = postgres(url.href);
  try {
    await assert.rejects(old`select current_database()`, { code: '42501' });
  } finally {
    await old.end();
  }
  const sanitized = source
    .split('\n')
    .filter((line) => !/^(?:SUPABASE_DB_URL|HUB_INSTAGRAM_QA_[A-Z0-9_]+)=/.test(line))
    .join('\n');
  writeFileSync(target, `${sanitized}\nSUPABASE_DB_URL=${url.href}\n`, { mode: 0o600 });
  console.log(
    JSON.stringify({
      legacyLogin: oldRole,
      controlDatabase: 'template1',
      cohortDatabase: 'postgres',
      legacyConnect: 'denied (42501)',
      bootSecurity: 'CONNECT privilege independently of Hub code',
    }),
  );
} finally {
  await admin.end();
}
