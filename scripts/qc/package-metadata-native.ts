/** Standalone native proof: creates and removes only its own named trust-auth fixture.
 * No application .env, production URL, provider or application consumer is loaded. */
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import postgres from 'postgres';
import { applyHubMigration } from '../db-migrate-core';
import { validateDisposableDatabaseUrl } from './disposable-postgres';
import { assertPackageMetadataPrivileges } from './package-metadata-privileges';
import {
  PACKAGE_METADATA_ORGS as ORGS,
  PACKAGE_METADATA_MATRIX,
} from '../qa/seed/package-metadata';
const root = resolve(import.meta.dirname, '../..');
const version = '20261227221500';
const name = `minion-p0a-${randomUUID().slice(0, 8)}`;
const db = 'minion_qc_package_metadata';
const marker = 'minion-package-metadata-disposable:v1';
const connections: postgres.Sql[] = [];
let created = false;
function docker(args: string[]) {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error(`Fixture Docker command failed (${args[0]})`);
  return r.stdout.trim();
}
function connection(url: string) {
  const c = postgres(url, {
    max: 1,
    prepare: false,
    onnotice: () => undefined,
    connection: { statement_timeout: 30000, application_name: 'package-metadata-native' },
  });
  connections.push(c);
  return c;
}
const contracts = Object.fromEntries(
  ['hostAbi', 'sdk', 'server', 'eventCatalog', 'schemaReader', 'schemaWriter'].map((k) => [
    k,
    '1.0.0',
  ]),
);
const actor = '20000000-0000-4000-8000-000000000001';
let checks = 0;
async function test(label: string, fn: () => Promise<void>) {
  await fn();
  checks++;
  console.log(`PASS ${label}`);
}
try {
  docker([
    'run',
    '--detach',
    '--name',
    name,
    '--label',
    `minion.task=ctx_0a7781fd1952`,
    '--memory',
    '1g',
    '--tmpfs',
    '/var/lib/postgresql/data:rw,size=512m',
    '-p',
    '127.0.0.1::5432',
    '-e',
    'POSTGRES_HOST_AUTH_METHOD=trust',
    '-e',
    'POSTGRES_USER=minion_qc',
    '-e',
    `POSTGRES_DB=${db}`,
    'postgres@sha256:ef257d85f76e48da1c64832459b59fcaba1a4dac97bf5d7450c77753542eee94',
  ]);
  created = true;
  const imageId = docker(['inspect', '--format', '{{.Image}}', name]);
  const port = docker([
    'inspect',
    '--format',
    '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}',
    name,
  ]);
  const bootstrapRaw = `postgresql://minion_qc@127.0.0.1:${port}/${db}`;
  const raw = `postgresql://postgres@127.0.0.1:${port}/${db}`;
  validateDisposableDatabaseUrl(bootstrapRaw, '1'); // Host URL differs only by the fixed fixture role.
  const bootstrap = connection(bootstrapRaw);
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      await bootstrap`select 1`;
      ready = true;
      break;
    } catch {
      await delay(250);
    }
  }
  assert.ok(ready, 'fixture ready');
  await bootstrap.unsafe(`CREATE ROLE postgres LOGIN NOSUPERUSER CREATEROLE BYPASSRLS;
    CREATE ROLE app_ledger NOLOGIN; CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN;
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      GRANT ALL ON TABLES TO anon, authenticated, service_role;
    ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
      GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    CREATE ROLE qa_untrusted LOGIN NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
    GRANT app_ledger TO postgres WITH SET TRUE, INHERIT FALSE;
    GRANT app_ledger,anon,authenticated TO qa_untrusted WITH SET TRUE, INHERIT FALSE;
    ALTER DATABASE ${db} OWNER TO postgres;`);
  const owner = connection(raw);
  const [profile] =
    await owner`select rolsuper,rolcreaterole,rolbypassrls,rolcanlogin,current_setting('createrole_self_grant') as self_grant from pg_roles where rolname=current_user`;
  assert.deepEqual(profile, {
    rolsuper: false,
    rolcreaterole: true,
    rolbypassrls: true,
    rolcanlogin: true,
    self_grant: '',
  });
  console.log(
    'HOST PostgreSQL',
    (await owner`show server_version`)[0].server_version,
    'LOGIN NOSUPERUSER CREATEROLE BYPASSRLS; createrole_self_grant empty',
  );
  await owner.unsafe(`COMMENT ON DATABASE ${db} IS '${marker}'`);
  const [identity] =
    await owner`select current_database() as db,current_user as owner, shobj_description(oid,'pg_database') as marker from pg_database where datname=current_database()`;
  assert.deepEqual(identity, { db, owner: 'postgres', marker });
  await owner.unsafe(`CREATE TABLE organizations(id uuid PRIMARY KEY,status text,role_model text,default_role_key text);
    CREATE TABLE profiles(id uuid PRIMARY KEY,deletion_pending boolean);
    CREATE TABLE organization_members(organization_id uuid,profile_id uuid,role text);
    CREATE TABLE member_roles(org_id uuid,profile_id uuid,role_key text);
    CREATE TABLE org_roles(org_id text,key text);
    CREATE TABLE permission_rules(org_id uuid,role_key text,module text,can_view boolean,can_create boolean,can_edit boolean,can_delete boolean,can_export boolean,can_manage boolean,if_owner boolean,field_level integer);
    CREATE TABLE app_modules(org_id uuid,module_id text,enabled boolean);
    CREATE TABLE org_apps(org_id uuid,app text);
    CREATE TABLE hub_migrations(version text PRIMARY KEY,applied_at timestamptz DEFAULT now());`);
  for (const org of ORGS) {
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await owner`insert into organization_members values(${org},${actor},'owner')`;
    await owner`insert into app_modules values(${org},'stock',false)`;
  }
  await owner`insert into profiles values(${actor},false)`;
  // Actual existing bridge, not a replacement implementation or a production connection.
  await owner.unsafe(
    readFileSync(
      resolve(root, 'supabase/migrations/20261116190000_operator_authority_bridge.sql'),
      'utf8',
    ),
  );
  const before = await owner`select * from app_modules order by org_id`;
  let body = readFileSync(
    resolve(root, `supabase/migrations/${version}_org_package_metadata.sql`),
    'utf8',
  );
  if (process.argv.includes('--mutation-drop-graph-guard')) {
    body = body.replace(
      /CREATE TRIGGER package_graph_guard BEFORE INSERT OR UPDATE ON public\.org_package_graphs\s+FOR EACH ROW EXECUTE FUNCTION public\.package_metadata_graph_guard\(\);/,
      '',
    );
  }
  await test('pre-existing role cannot be silently adopted', async () => {
    await owner`create role package_metadata_writer nologin`;
    const original =
      await owner`select oid,rolname,rolcanlogin from pg_roles where rolname='package_metadata_writer'`;
    try {
      await assert.rejects(
        applyHubMigration(owner, { version, body }),
        /package_metadata_role_conflict/,
      );
      assert.deepEqual(
        await owner`select oid,rolname,rolcanlogin from pg_roles where rolname='package_metadata_writer'`,
        original,
      );
      assert.equal((await owner`select * from hub_migrations where version=${version}`).length, 0);
    } finally {
      await owner`drop role package_metadata_writer`;
    }
  });
  await test('real runner apply and ledger; repeat is no-op', async () => {
    const blocker = connection(raw);
    let release!: () => void;
    let locked!: () => void;
    const held = new Promise<void>((r) => (release = r)),
      ready = new Promise<void>((r) => (locked = r));
    const competing = blocker.begin(async (tx) => {
      await tx`update organizations set status=status where id=${ORGS[0]}`;
      locked();
      await held;
    });
    await ready;
    const refusedAt = performance.now();
    try {
      await assert.rejects(
        applyHubMigration(owner, { version, body }),
        (e: unknown) => e instanceof postgres.PostgresError && e.code === '55P03',
      );
      assert.equal((await bootstrap`select * from hub_migrations`).length, 0);
      assert.equal(
        (
          await bootstrap`select * from pg_roles where rolname in ('package_metadata_reader','package_metadata_writer')`
        ).length,
        0,
      );
    } finally {
      release();
      await competing;
    }
    console.log(
      'LOCK refusal ms',
      Math.round(performance.now() - refusedAt),
      '(three default 5s waits and two 2s pauses)',
    );
    const observer = connection(raw),
      writer = connection(raw);
    const [{ pid: writerPid }] = await writer`select pg_backend_pid() as pid`;
    const started = performance.now();
    let migrationFinished = false;
    const migration = applyHubMigration(owner, {
      version,
      body: body + '\nSELECT pg_sleep(0.5);',
    }).then((result) => {
      migrationFinished = true;
      return result;
    });
    let seen = false;
    for (let n = 0; n < 300; n++) {
      const rows =
        await observer`select 1 from pg_locks where relation='organizations'::regclass and mode='ShareRowExclusiveLock' and granted`;
      if (rows.length) {
        seen = true;
        break;
      }
      await delay(5);
    }
    assert.ok(seen, 'migration organizations lock observed');
    const holdObserved = performance.now();
    await observer`select * from organizations where id=${ORGS[1]}`;
    assert.equal(migrationFinished, false, 'SELECT finished before migration commit');
    let writeDone = false;
    const write = writer`update organizations set status=status where id=${ORGS[1]}`.then(() => {
      writeDone = true;
    });
    await delay(50);
    assert.equal(writeDone, false, 'old writer waits while SELECT continues');
    assert.equal(
      (await observer`select wait_event_type from pg_stat_activity where pid=${writerPid}`)[0]
        .wait_event_type,
      'Lock',
    );
    assert.equal(await migration, true);
    await write;
    console.log(
      'LOCK measured observed hold ms',
      Math.round(performance.now() - holdObserved),
      'total migration ms',
      Math.round(performance.now() - started),
      'includes deliberate 500ms disposable hold; writer resumed',
    );
    assert.equal(await applyHubMigration(owner, { version, body }), false);
    assert.equal((await owner`select * from hub_migrations where version=${version}`).length, 1);
  });
  const privilegesVersion = '20261229180000';
  const privilegesBody = readFileSync(
    resolve(root, `supabase/migrations/${privilegesVersion}_org_package_metadata_privileges.sql`),
    'utf8',
  );
  assert.equal(
    await applyHubMigration(owner, { version: privilegesVersion, body: privilegesBody }),
    true,
  );
  await test('only the two package roles hold any package metadata privilege', () =>
    assertPackageMetadataPrivileges(owner),
  );
  await test('trusted SET-only memberships; untrusted sessions cannot switch', async () => {
    const memberships =
      await owner`select r.rolname,m.admin_option,m.inherit_option,m.set_option from pg_auth_members m join pg_roles r on r.oid=m.roleid join pg_roles u on u.oid=m.member where u.rolname='postgres' and r.rolname like 'package_metadata_%'`;
    for (const role of ['package_metadata_reader', 'package_metadata_writer']) {
      const rows = memberships.filter((x) => x.rolname === role);
      assert.ok(
        rows.some((x) => x.admin_option && !x.inherit_option && !x.set_option),
        'creator admin-only grant retained',
      );
      assert.ok(
        rows.some((x) => !x.admin_option && !x.inherit_option && x.set_option),
        'explicit SET-only grant',
      );
    }
    const untrusted = connection(raw.replace('://postgres@', '://qa_untrusted@'));
    for (const effective of ['qa_untrusted', 'app_ledger', 'anon', 'authenticated']) {
      for (const target of ['package_metadata_reader', 'package_metadata_writer']) {
        await assert.rejects(
          untrusted.begin(async (tx) => {
            if (effective !== 'qa_untrusted') await tx.unsafe('SET LOCAL ROLE ' + effective);
            assert.equal((await tx`select current_user as role`)[0].role, effective);
            await tx.unsafe('SET LOCAL ROLE ' + target);
          }),
          (e: unknown) => e instanceof postgres.PostgresError && e.code === '42501',
        );
      }
    }
  });
  const a = connection(raw),
    b = connection(raw),
    peer = connection(raw);
  async function scope(tx: postgres.TransactionSql, org: string, role = 'package_metadata_writer') {
    await tx`select set_config('role',${role},true),set_config('app.current_org_id',${org},true),set_config('app.current_profile_id',${actor},true)`;
  }
  async function prepare(
    c: postgres.Sql,
    org: string,
    id: string,
    expected = 0,
    payload = 'same',
    abort = false,
    meet?: () => Promise<void>,
    documents: {
      snapshot?: Record<string, string>;
      receipt?: Record<string, string>;
      policy?: Record<string, string>;
    } = {},
  ) {
    const binding = { org, id, expected, payload };
    const hash = createHash('sha256').update(JSON.stringify(binding)).digest('hex');
    return c.begin(async (tx) => {
      await scope(tx, org, 'app_ledger');
      if (meet) await meet();
      const [admission] =
        await tx`select public.minion_operator_authority_v1(${org}::uuid,${actor}::uuid,true) as authority`;
      assert.equal(admission.authority.membershipRole, 'owner');
      await scope(tx, org);
      const [role] =
        await tx`select r.rolsuper,r.rolbypassrls,r.rolname,c.relowner=r.oid as owns from pg_roles r cross join pg_class c where r.rolname=current_user and c.oid='org_package_graphs'::regclass`;
      assert.deepEqual(role, {
        rolsuper: false,
        rolbypassrls: false,
        rolname: 'package_metadata_writer',
        owns: false,
      });
      const [prior] =
        await tx`select * from org_package_operations where org_id=${org} and action='prepare' and operation_id=${id}`;
      if (prior) {
        if (prior.input_hash !== hash) throw new Error('operation_conflict');
        return prior.receipt_id as string;
      }
      await tx`insert into org_package_graphs(org_id) values(${org}) on conflict do nothing`;
      const [g] = await tx`select * from org_package_graphs where org_id=${org} for update`;
      if (Number(g.graph_revision) !== expected) throw new Error('stale_revision');
      if (!expected) {
        assert.equal(g.metadata_state, 'empty');
        assert.equal(g.graph_revision, '0');
        assert.equal(g.execution_generation, '0');
        assert.equal(g.catalog_set_ref, null);
        assert.deepEqual(g.created_at, g.updated_at);
        assert.equal(g.prepared_receipt_id, null);
        assert.equal(g.applied_receipt_id, null);
        assert.equal(g.host_contracts, null);
      }
      const receipt = randomUUID();
      await tx`insert into org_package_operations(org_id,action,operation_id,receipt_id,status,input_hash,input_binding,actor_profile_id,
        expected_revision,expected_generation,result_revision,result_generation,catalog_set_ref,host_contracts,policy_evidence,snapshot,receipt)
        values(${org},'prepare',${id},${receipt},'accepted',${hash},${tx.json(binding)},${actor},${expected},${expected},${expected + 1},${expected + 1},'synthetic',${tx.json(contracts)},${tx.json(documents.policy ?? {})},${tx.json(documents.snapshot ?? {})},${tx.json(documents.receipt ?? {})})`;
      await tx`update org_package_graphs set graph_revision=${expected + 1},execution_generation=${expected + 1},metadata_state='prepared',catalog_set_ref='synthetic',host_contracts=${tx.json(contracts)},prepared_receipt_id=${receipt} where org_id=${org} and graph_revision=${expected}`;
      if (abort) throw new Error('injected_abort');
      return receipt;
    });
  }
  await test('absent first header; twenty retries; changed hash refuses', async () => {
    const id = randomUUID();
    const receipt = await prepare(a, ORGS[0], id);
    for (let i = 0; i < 20; i++) assert.equal(await prepare(a, ORGS[0], id), receipt);
    await assert.rejects(prepare(a, ORGS[0], id, 0, 'changed'), /operation_conflict/);
    const [g] = await owner`select * from org_package_graphs where org_id=${ORGS[0]}`;
    assert.equal(g.graph_revision, '1');
    assert.equal(g.prepared_receipt_id, receipt);
    assert.equal(
      (await owner`select * from org_package_operations where org_id=${ORGS[0]}`).length,
      1,
    );
  });
  let peerSnapshot: unknown;
  function twoCreators() {
    let arrived = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async () => {
      if (++arrived === 2) release();
      await ready;
    };
  }
  await test('distinct concurrent first IDs: one CAS winner; peer succeeds', async () => {
    const org = randomUUID();
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await owner`insert into organization_members values(${org},${actor},'owner')`;
    const meet = twoCreators();
    const results = await Promise.allSettled([
      prepare(a, org, randomUUID(), 0, 'same', false, meet),
      prepare(b, org, randomUUID(), 0, 'same', false, meet),
      prepare(peer, ORGS[1], randomUUID()),
    ]);
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 2);
    const fail = results.find((x) => x.status === 'rejected');
    assert.ok(fail?.status === 'rejected' && /stale_revision/.test(String(fail.reason)));
    assert.equal((await owner`select * from org_package_operations where org_id=${org}`).length, 1);
    peerSnapshot = await owner`select * from org_package_graphs where org_id=${ORGS[1]}`;
  });
  await test('identical concurrent first ID returns one receipt', async () => {
    const org = randomUUID(),
      id = randomUUID();
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await owner`insert into organization_members values(${org},${actor},'owner')`;
    const meet = twoCreators();
    const [x, y] = await Promise.all([
      prepare(a, org, id, 0, 'same', false, meet),
      prepare(b, org, id, 0, 'same', false, meet),
    ]);
    assert.equal(x, y);
    assert.equal((await owner`select * from org_package_operations where org_id=${org}`).length, 1);
  });
  await test('abort rolls back first header/receipt and existing header advance', async () => {
    const org = randomUUID();
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await owner`insert into organization_members values(${org},${actor},'owner')`;
    await assert.rejects(prepare(a, org, randomUUID(), 0, 'same', true), /injected_abort/);
    assert.equal((await owner`select * from org_package_graphs where org_id=${org}`).length, 0);
    await assert.rejects(prepare(a, ORGS[0], randomUUID(), 1, 'same', true), /injected_abort/);
    assert.equal(
      (await owner`select graph_revision from org_package_graphs where org_id=${ORGS[0]}`)[0]
        .graph_revision,
      '1',
    );
  });
  await test('invalid org and revoked membership refuse before insert', async () => {
    await assert.rejects(prepare(a, randomUUID(), randomUUID()));
    const org = randomUUID();
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await assert.rejects(prepare(a, org, randomUUID()));
    assert.equal((await owner`select * from org_package_graphs where org_id=${org}`).length, 0);
    const beforeRevocation = await owner`select * from org_package_graphs where org_id=${ORGS[0]}`;
    const [accepted] =
      await owner`select operation_id from org_package_operations where org_id=${ORGS[0]} limit 1`;
    await owner`delete from organization_members where organization_id=${ORGS[0]} and profile_id=${actor}`;
    await assert.rejects(prepare(a, ORGS[0], accepted.operation_id));
    assert.deepEqual(
      await owner`select * from org_package_graphs where org_id=${ORGS[0]}`,
      beforeRevocation,
    );
    await owner`insert into organization_members values(${ORGS[0]},${actor},'owner')`;
  });
  await test('forced tenant read/count/write isolation and reader privileges', async () => {
    await a.begin(async (tx) => {
      await scope(tx, ORGS[0], 'package_metadata_reader');
      assert.equal(
        (await tx`select count(*)::int as n from org_package_graphs where org_id=${ORGS[1]}`)[0].n,
        0,
      );
    });
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`insert into org_package_graphs(org_id) values(${ORGS[1]})`;
      }),
      (e: unknown) =>
        e instanceof postgres.PostgresError &&
        e.code === '42501' &&
        /row-level security/.test(e.message),
    );
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0], 'package_metadata_reader');
        await tx`update org_package_graphs set graph_revision=2`;
      }),
    );
    for (const org of ['', 'invalid'])
      await a.begin(async (tx) => {
        await scope(tx, org, 'package_metadata_reader');
        assert.equal((await tx`select count(*)::int as n from org_package_graphs`)[0].n, 0);
      });
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0], 'app_ledger');
        await tx`select * from org_package_graphs`;
      }),
    );
  });
  await test('immutable receipts, no truncate, no header reset, no orphan bootstrap', async () => {
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`update org_package_operations set status='accepted'`;
      }),
    );
    // Accidental future UPDATE grant still cannot bypass the metadata-only trigger.
    await owner`grant update on org_package_operations to package_metadata_writer`;
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`update org_package_operations set status='accepted'`;
      }),
      /package_metadata_immutable/,
    );
    await owner`revoke update on org_package_operations from package_metadata_writer`;
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`truncate org_package_operations`;
      }),
    );
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`update org_package_graphs set graph_revision=0`;
      }),
    );
    const org = randomUUID();
    await owner`insert into organizations values(${org},'active','legacy',null)`;
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, org);
        await tx`insert into org_package_graphs(org_id) values(${org})`;
      }),
      /package_bootstrap_incomplete/,
    );
  });
  await test('graph guard refuses timestamp rewrite and receipt-consistent non-unit jump', async () => {
    const snapshot = async () => ({
      graphs: await owner`select * from org_package_graphs where org_id=${ORGS[0]}`,
      operations:
        await owner`select * from org_package_operations where org_id=${ORGS[0]} order by operation_id`,
    });
    const before = await snapshot();
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx`update org_package_graphs set created_at=created_at-interval '1 second' where org_id=${ORGS[0]}`;
      }),
      /package_transition_invalid/,
    );
    assert.deepEqual(await snapshot(), before);
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        const receipt = randomUUID();
        await tx`insert into org_package_operations(org_id,action,operation_id,receipt_id,status,input_hash,input_binding,actor_profile_id,expected_revision,expected_generation,result_revision,result_generation,catalog_set_ref,host_contracts,policy_evidence,snapshot,receipt)
        values(${ORGS[0]},'prepare',${randomUUID()},${receipt},'accepted',${'a'.repeat(64)},'{}',${actor},2,2,3,3,'synthetic',${tx.json(contracts)},'{}','{}','{}')`;
        await tx`update org_package_graphs set graph_revision=3,execution_generation=3,prepared_receipt_id=${receipt} where org_id=${ORGS[0]}`;
      }),
      /package_transition_invalid/,
    );
    assert.deepEqual(await snapshot(), before);
    // The later inclusive-byte case performs a legal +1 and retains historical receipts.
  });
  await test('contract, object, byte and state bounds reject before commit', async () => {
    assert.equal(
      (await owner`select package_metadata_contracts_valid('{}'::jsonb) as valid`)[0].valid,
      false,
    );
    assert.equal(
      (await owner`select package_metadata_contracts_valid(${owner.json(contracts)}) as valid`)[0]
        .valid,
      true,
    );
    const columns = [
      'org_id',
      'action',
      'operation_id',
      'receipt_id',
      'status',
      'input_hash',
      'input_binding',
      'actor_profile_id',
      'service_purpose',
      'expected_revision',
      'expected_generation',
      'result_revision',
      'result_generation',
      'catalog_set_ref',
      'host_contracts',
      'policy_evidence',
      'snapshot',
      'receipt',
      'created_at',
      'accepted_at',
    ];
    const bad: [string, string][] = [
      ['action', "'adopt'"],
      ['status', "'prepared'"],
      ['input_hash', "'invalid'"],
      ['service_purpose', "'unapproved'"],
      ['result_revision', '9007199254740991'],
      ['catalog_set_ref', "repeat('x',257)"],
      ['host_contracts', "'{}'::jsonb"],
      [
        'host_contracts',
        "jsonb_build_object('hostAbi',repeat('x',257),'sdk','1','server','1','eventCatalog','1','schemaReader','1','schemaWriter','1')",
      ],
      ['snapshot', "'[]'::jsonb"],
      ['snapshot', "jsonb_build_object('x',repeat('x',1048576))"],
      ['input_binding', "jsonb_build_object('x',repeat('x',1048576))"],
      ['receipt', "jsonb_build_object('x',repeat('x',65536))"],
      ['policy_evidence', "jsonb_build_object('x',repeat('x',65536))"],
    ];
    for (const [field, expression] of bad) {
      const values = columns
        .map((c) =>
          c === field
            ? expression
            : c === 'operation_id' || c === 'receipt_id'
              ? 'gen_random_uuid()'
              : c,
        )
        .join(',');
      await assert.rejects(
        a.begin(async (tx) => {
          await scope(tx, ORGS[0]);
          await tx.unsafe(
            `insert into org_package_operations(${columns.join(',')}) select ${values} from org_package_operations where org_id=$1 limit 1`,
            [ORGS[0]],
          );
        }),
        (error: unknown) =>
          error instanceof postgres.PostgresError &&
          error.code === '23514' &&
          Boolean(error.constraint_name),
      );
    }
    // A well-shaped but unlinked immutable receipt is also forbidden at commit.
    const values = columns
      .map((c) => (c === 'operation_id' || c === 'receipt_id' ? 'gen_random_uuid()' : c))
      .join(',');
    await assert.rejects(
      a.begin(async (tx) => {
        await scope(tx, ORGS[0]);
        await tx.unsafe(
          `insert into org_package_operations(${columns.join(',')}) select ${values} from org_package_operations where org_id=$1 limit 1`,
          [ORGS[0]],
        );
      }),
      /package_receipt_unlinked/,
    );
    await assert.rejects(prepare(a, 'invalid-uuid', randomUUID()));
    const fullContracts = Object.fromEntries(
      Object.keys(contracts).map((k) => [k, 'x'.repeat(256)]),
    );
    assert.equal(
      (
        await owner`select package_metadata_contracts_valid(${owner.json(fullContracts)}) as valid`
      )[0].valid,
      true,
    );
    await prepare(a, ORGS[0], randomUUID(), 1, 'byte-boundary', false, undefined, {
      snapshot: { x: 'x'.repeat(1048567) },
      receipt: { x: 'x'.repeat(65527) },
      policy: { x: 'x'.repeat(65527) },
    });
    const [sizes] =
      await owner`select octet_length(snapshot::text) as snapshot,octet_length(receipt::text) as receipt,octet_length(policy_evidence::text) as policy from org_package_operations where org_id=${ORGS[0]} and expected_revision=1`;
    assert.deepEqual(sizes, { snapshot: 1048576, receipt: 65536, policy: 65536 });
  });
  await test('pool role/context reset and unchanged legacy rows', async () => {
    const [state] =
      await a`select current_user as role,current_setting('app.current_org_id',true) as org`;
    assert.equal(state.role, 'postgres');
    assert.ok(!state.org);
    assert.deepEqual(await owner`select * from app_modules order by org_id`, before);
    assert.deepEqual(
      await owner`select * from org_package_graphs where org_id=${ORGS[1]}`,
      peerSnapshot,
    );
    assert.equal((await owner`select count(*)::int as n from org_apps`)[0].n, 0);
  });
  // TODO(handoff): before the first real caller, qualify exact historical Hub AND worker artifacts and restricted-role entry; storage tests do not prove full compiled compatibility (Spec 212 WP2 T006).
  // TODO(handoff): complete whole-app check/test/build qualification within an approved resource budget before merge; see the matching Meta proposal OI-12.
  console.log(
    JSON.stringify({
      checks,
      matrix: PACKAGE_METADATA_MATRIX.length,
      migrationVersion: version,
      server: 'PostgreSQL 17',
      imageId,
      scope: 'disposable storage/bridge proof; full old Hub/worker compiled builds not run',
    }),
  );
} finally {
  await Promise.all(connections.map((c) => c.end({ timeout: 5 }).catch(() => undefined)));
  if (created) {
    assert.equal(
      docker(['inspect', '--format', '{{index .Config.Labels \"minion.task\"}}', name]),
      'ctx_0a7781fd1952',
    );
    docker(['rm', '--force', name]);
  }
}
