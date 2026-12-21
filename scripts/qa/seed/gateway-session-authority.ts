import type postgres from 'postgres';
import { GATEWAY_SESSION_AUTHORITY_MATRIX } from './matrix';
import { openDisposablePostgres } from '../../qc/disposable-postgres';

export const L1_FIXTURE = Object.freeze({
  orgA: '10000000-0000-4000-8000-000000000001',
  orgB: '10000000-0000-4000-8000-000000000002',
  actor: '20000000-0000-4000-8000-000000000001',
  delegate: '20000000-0000-4000-8000-000000000002',
  actorB: '20000000-0000-4000-8000-000000000003',
  readOnlyA: '20000000-0000-4000-8000-000000000004',
  readOnlyB: '20000000-0000-4000-8000-000000000005',
  inactive: '20000000-0000-4000-8000-000000000006',
  ordinaryAdmin: '20000000-0000-4000-8000-000000000007',
  serviceActor: '20000000-0000-4000-8000-000000000008',
  agentSelector: 'shared-agent',
  peerSelector: 'shared-peer',
  operationSelector: 'shared-operation',
  gateway: '30000000-0000-4000-8000-000000000001',
  otherGateway: '30000000-0000-4000-8000-000000000002',
});

/** Native-only seed. Rechecks the actual marked owner before touching fixture rows. */
export async function seedGatewaySessionAuthority(connection: postgres.Sql) {
  const guard = await openDisposablePostgres();
  try {
    const [identity] =
      await connection`select current_database() as name, current_user as owner,host(inet_server_addr()) as address,
      shobj_description(oid,'pg_database') as marker from pg_database where datname=current_database()`;
    const [expected] = await guard.owner`select current_database() as name`;
    if (
      identity.name !== expected.name ||
      identity.owner !== 'minion_qc' ||
      identity.marker !== 'minion-360-disposable:v1' ||
      !['127.0.0.1', '::1'].includes(identity.address)
    )
      throw new Error('L1 seed requires owned fixture');
    const f = L1_FIXTURE;
    for (const [id, name] of [
      [f.orgA, 'L1-A'],
      [f.orgB, 'L1-B'],
    ])
      await connection`insert into public.organizations(id,name,status) values (${id},${name},'active') on conflict do nothing`;
    for (const [id, org, role] of [
      [f.actor, f.orgA, 'owner'],
      [f.delegate, f.orgA, 'owner'],
      [f.actorB, f.orgB, 'owner'],
      [f.readOnlyA, f.orgA, 'viewer'],
      [f.readOnlyB, f.orgB, 'viewer'],
      [f.inactive, f.orgA, 'owner'],
      [f.ordinaryAdmin, f.orgA, 'admin'],
      [f.serviceActor, f.orgA, 'admin'],
    ]) {
      await connection`insert into public.profiles(id,deletion_pending) values (${id},${id === f.inactive}) on conflict do nothing`;
      await connection`insert into public.organization_members(organization_id,profile_id,role)
        values (${org},${id},${role}) on conflict do nothing`;
    }
    for (const [id, channel] of [
      [f.gateway, 'dev'],
      [f.otherGateway, 'prd'],
    ])
      await connection`insert into public.gateway(id,channel) values (${id},${channel}) on conflict do nothing`;
    for (const org of [f.orgA, f.orgB])
      await connection`insert into public.org_binding_placement(org_id,gateway_id)
        values (${org},${f.gateway}) on conflict do nothing`;
    return GATEWAY_SESSION_AUTHORITY_MATRIX.map((entry, index) => ({
      id: entry.id,
      orgId: index === 0 ? f.orgA : f.orgB,
      actorId: index === 0 ? f.actor : f.actorB,
      canonicalKey: index === 0 ? 'a-session' : 'b-session',
      sessionId: index === 0 ? 'id-a-session' : 'id-b-session',
      storageIncarnation: index === 0 ? 'fixture-boot-a' : 'fixture-boot-b',
      agentSelector: f.agentSelector,
      peerSelector: f.peerSelector,
      operationSelector: f.operationSelector,
    }));
  } finally {
    await guard.close();
  }
}
