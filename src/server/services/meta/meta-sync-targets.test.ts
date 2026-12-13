import { describe, expect, it } from 'vitest';
import type { MetaAsset, MetaConnection, MetaSyncJob } from '$server/db/pg-meta-schema';
import {
  pendingMetaTargets,
  selectMetaSyncTargets,
  targetDue,
  type TargetProgress,
} from './meta-sync-targets';

const now = new Date('2026-12-12T16:00:00Z');
const on = { mode: 'qualified', enabled: true, revision: 0 } as const;
const off = { ...on, enabled: false, revision: 1 };
const restored = { ...on, revision: 2 };
const orgId = 'alpha';
function connection(id: string, kind: string, grantedScopes: string[]): MetaConnection {
  return {
    id,
    orgId,
    kind,
    fbUserId: id,
    tokenCiphertext: `${id}:token`,
    tokenIv: 'iv',
    tokenExpiresAt: null,
    grantedScopes,
    status: 'active',
    connectedBy: null,
    createdAt: now,
    updatedAt: now,
  };
}
function asset(id: string, connectionId: string, kind: string): MetaAsset {
  return {
    id,
    orgId,
    connectionId,
    kind,
    externalId: id,
    name: id,
    enabled: true,
    pageTokenCiphertext: kind === 'page' ? 'page-token' : null,
    pageTokenIv: kind === 'page' ? 'iv' : null,
    currency: null,
    parentPageId: null,
    meta: {},
    createdAt: now,
  };
}
const assets = [
  asset('ig', 'ig-connection', 'ig'),
  asset('page', 'flb', 'page'),
  asset('ad', 'flb', 'ad_account'),
];
const connections = [
  connection('ig-connection', 'ig_login', [
    'instagram_business_basic',
    'instagram_business_manage_messages',
  ]),
  connection('flb', 'flb', ['ads_read']),
];
const job = {
  id: 'job',
  orgId,
  kind: 'posts',
  status: 'queued',
  pageCursor: null,
  since: '2026-09-01',
  until: null,
  counts: {},
  error: null,
  leaseOwner: null,
  leaseGeneration: 0,
  leaseExpiresAt: null,
  startedAt: null,
  finishedAt: null,
  createdAt: now,
} satisfies MetaSyncJob;

function checkpoint(
  target: ReturnType<typeof selectMetaSyncTargets>[number],
  patch: Partial<TargetProgress> = {},
): TargetProgress {
  return {
    orgId,
    kind: target.kind,
    targetKey: target.key,
    jobId: job.id,
    windowSince: job.since,
    bindingVersion: target.bindingVersion,
    cursor: null,
    policyRevision: target.revision,
    retryPending: false,
    attemptedAt: now,
    advancedAt: now,
    completedAt: now,
    completedRevision: target.revision,
    ...patch,
  };
}

describe('scoped Meta work admission', () => {
  it('admits each capability only through its eligible owning target', () => {
    expect(
      selectMetaSyncTargets(off, assets, connections, [], now).map(({ kind, asset }) => [
        kind,
        asset.id,
      ]),
    ).toEqual([
      ['posts', 'page'],
      ['messages', 'page'],
      ['messages_tail', 'page'],
      ['ads', 'ad'],
    ]);
    expect(selectMetaSyncTargets(off, assets.slice(0, 1), connections, [], now)).toEqual([]);
  });

  it('keeps a completed sibling fresh and wakes only the restored Instagram target', () => {
    const checkpoints = selectMetaSyncTargets(on, assets, connections, [], now)
      .filter((target) => target.kind === 'posts')
      .map((target) => checkpoint(target));
    const offTargets = selectMetaSyncTargets(off, assets, connections, checkpoints, now);
    expect(pendingMetaTargets(offTargets, job, now)).toEqual([]);
    const onTargets = selectMetaSyncTargets(restored, assets, connections, checkpoints, now);
    expect(
      pendingMetaTargets(onTargets, { ...job, id: 'later-tick' }, now).map(
        (target) => target.asset.id,
      ),
    ).toEqual(['ig']);
  });

  it('reopens a due Facebook checkpoint in the same mixed job while Instagram is off', () => {
    const earlier = new Date('2026-12-10T16:00:00Z');
    const checkpoints = selectMetaSyncTargets(on, assets, connections, [], earlier)
      .filter((target) => target.kind === 'posts')
      .map((target) =>
        checkpoint(target, { attemptedAt: earlier, advancedAt: earlier, completedAt: earlier }),
      );
    const eligible = selectMetaSyncTargets(off, assets, connections, checkpoints, now);

    expect(pendingMetaTargets(eligible, job, now).map((target) => target.asset.id)).toEqual([
      'page',
    ]);
  });

  it('reopens a completed tail in a later sweep while preserving the current sweep', () => {
    const tail = selectMetaSyncTargets(off, assets, connections, [], now).find(
      (target) => target.kind === 'messages_tail',
    )!;
    const tailJob = { ...job, kind: tail.kind };
    const completed = new Date('2026-12-12T16:00:01Z');
    const later = new Date('2026-12-12T16:01:00Z');
    const eligible = selectMetaSyncTargets(
      off,
      assets,
      connections,
      [checkpoint(tail, { attemptedAt: completed, advancedAt: completed, completedAt: completed })],
      later,
    );

    expect(pendingMetaTargets(eligible, tailJob, now)).toEqual([]);
    expect(pendingMetaTargets(eligible, tailJob, later).map((target) => target.asset.id)).toEqual([
      'page',
    ]);
  });

  it('selects an unvisited sibling ahead of retrying an earlier target', () => {
    const ig = selectMetaSyncTargets(on, assets, connections, [], now)[0];
    const progress = checkpoint(ig, { retryPending: true, completedAt: null });
    const targets = selectMetaSyncTargets(on, assets, connections, [progress], now);
    expect(targetDue(targets[0], now)).toBe(true);
    expect(pendingMetaTargets(targets, job, now).map((target) => target.asset.id)).toEqual([
      'page',
      'ig',
    ]);
  });
});
