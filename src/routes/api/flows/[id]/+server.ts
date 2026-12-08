import {
  FLOW_ACTOR_HEADER,
  FLOW_ORG_HEADER,
  FLOW_VERSION_CONFLICT,
  flowVersion,
} from '$lib/flows/editor-scope';
import type { RequestHandler } from '@sveltejs/kit';
import { json, error } from '@sveltejs/kit';
import { flows } from '$server/db/pg-schema/flows';
import { and, eq } from 'drizzle-orm';
import { nextFlowWriteVersion } from '$server/db/flow-write-version';
import { invalidateTags, tags } from '@minion-stack/cache';
import { requireAuth } from '$server/auth/authorize';
import { getFlowsCtx, type FlowsCtx } from '$server/auth/flows-ctx';
import { withOrgCore } from '$server/db/with-org-core';
import { flowPluginId } from '$lib/flows/plugin-source';

/**
 * Resolve a flow and verify it belongs to the caller's org. Org-shared: any
 * member of the org may read/edit/delete the org's flows. Strictly scoped by
 * tenant — no legacy null-tenant allowance. Throws 404 if not found in-org.
 */
async function requireFlowInOrg(tenantId: string, flowId: string, ctx: FlowsCtx) {
  const [flow] = await withOrgCore(ctx, (tx) =>
    tx
      .select()
      .from(flows)
      .where(and(eq(flows.id, flowId), eq(flows.tenantId, tenantId))),
  );

  if (!flow) throw error(404, 'Flow not found');

  return flow;
}

export const GET: RequestHandler = async ({ locals, params }) => {
  requireAuth(locals);
  const ctx = await getFlowsCtx(locals);
  if (!ctx) throw error(401);

  const flow = await requireFlowInOrg(ctx.tenantId, params.id!, ctx);

  return json({
    flow: {
      ...flow,
      active: flow.active,
      nodes: JSON.parse(flow.nodes),
      edges: JSON.parse(flow.edges),
      pluginId: flowPluginId(flow.config),
      groupId: flow.groupId ?? null,
    },
  });
};

export const PUT: RequestHandler = async ({ locals, params, request }) => {
  const actor = requireAuth(locals);
  const ctx = await getFlowsCtx(locals);
  if (!ctx) throw error(401);
  const expectedOrg = request.headers.get(FLOW_ORG_HEADER);
  if (expectedOrg && expectedOrg !== ctx.tenantId) throw error(409, 'Flow organization changed');
  const expectedActor = request.headers.get(FLOW_ACTOR_HEADER);
  if (expectedActor && expectedActor !== actor.id) throw error(409, 'Flow editor changed');

  const body = await request.json();
  const { name, nodes, edges, active, expectedUpdatedAt } = body as {
    name?: string;
    nodes?: unknown[];
    edges?: unknown[];
    active?: boolean;
    expectedUpdatedAt?: unknown;
  };
  const expectedVersion = flowVersion(expectedUpdatedAt);
  if (expectedUpdatedAt !== undefined && expectedVersion === undefined) {
    throw error(400, 'Invalid flow version');
  }

  const target = and(eq(flows.id, params.id!), eq(flows.tenantId, ctx.tenantId));
  const saved = await withOrgCore(ctx, async (tx) => {
    // Read the version and write under the same row lock. This identifies the
    // exact version a successful PUT replaced, even with two independent editors.
    const [previous] = await tx
      .select({ updatedAt: flows.updatedAt })
      .from(flows)
      .where(target)
      .for('update');
    if (!previous) throw error(404, 'Flow not found');
    if (expectedVersion !== undefined && previous.updatedAt !== expectedVersion) {
      throw error(409, { message: 'The saved flow changed', code: FLOW_VERSION_CONFLICT });
    }
    const [committed] = await tx
      .update(flows)
      .set({
        updatedAt: nextFlowWriteVersion(),
        ...(name !== undefined ? { name } : {}),
        ...(nodes !== undefined ? { nodes: JSON.stringify(nodes) } : {}),
        ...(edges !== undefined ? { edges: JSON.stringify(edges) } : {}),
        ...(active !== undefined ? { active } : {}),
      })
      .where(target)
      .returning({ updatedAt: flows.updatedAt, name: flows.name });
    if (!committed) throw error(404, 'Flow not found');
    return { ...committed, previousUpdatedAt: previous.updatedAt };
  });

  await invalidateTags(tags.tenantDomain(ctx.tenantId, 'flows'));

  return json({ ok: true, ...saved });
};

export const DELETE: RequestHandler = async ({ locals, params }) => {
  requireAuth(locals);
  const ctx = await getFlowsCtx(locals);
  if (!ctx) throw error(401);

  const existing = await requireFlowInOrg(ctx.tenantId, params.id!, ctx);

  // Instances (incl. plugin-template duplicates) are deletable by any org member.
  // The plugin's group container is what's protected — see /api/flow-groups/[id].
  await withOrgCore(ctx, (tx) => tx.delete(flows).where(eq(flows.id, existing.id)));

  await invalidateTags(tags.tenantDomain(ctx.tenantId, 'flows'));

  return json({ ok: true });
};
