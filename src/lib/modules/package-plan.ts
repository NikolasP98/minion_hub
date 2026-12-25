/** Pure offline planning only. No caller imports this module into a runtime installation path. */
import { compareVersionStrings } from '$lib/plugins/compat';
import {
  admitPackageInput,
  asciiCompare,
  satisfiesRange,
  type CatalogDescriptor,
  type PackageEnvelope,
  type PackageSnapshot,
} from './package-manifest';
import {
  PackageRejection,
  ResolutionBudget,
  checkLimit,
  refuse,
  type PackageRefusal,
  type RefusalCode,
} from './package-limits';
import { isRemovableContribution, stageRegistry } from './package-registry';

type Edge = PackageSnapshot['edges'][number];
type Selection = Map<string, CatalogDescriptor>;
type Requirements = Map<string, string[]>;
type SearchState = { selected: Selection; needs: Requirements; edges: Edge[] };
export type PackagePlan =
  | PackageRefusal
  | {
      ok: true;
      published: false;
      expectedRevision: number;
      expectedGeneration: number;
      candidate: Readonly<PackageSnapshot>;
      impact: {
        added: readonly string[];
        removed: readonly string[];
        changed: readonly string[];
        disabled: readonly string[];
      };
      counters: {
        candidate_trials: number;
        resolution_steps: number;
        expansions: Readonly<Record<string, number>>;
      };
    };
const edgeKey = (e: Edge) => `${e.owner}/${e.dependency}`;

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function verifySnapshot(
  env: PackageEnvelope,
  catalog: readonly CatalogDescriptor[],
  budget: ResolutionBudget,
): void {
  const prior = env.prior;
  if (env.expectedRevision !== prior.revision) refuse('stale_revision');
  if (env.expectedGeneration !== prior.generation) refuse('stale_generation');
  if (env.tenantId !== prior.tenantId) refuse('incomplete_snapshot');
  checkLimit('selected_packages', prior.packages.length, 'resolution');
  checkLimit('selected_edges', prior.edges.length, 'resolution');
  if (
    prior.registry.length > 64 * 32 ||
    prior.roots.length > 16 ||
    env.remove.length > 64 * 32 ||
    env.disabled.length > 64
  )
    refuse('incomplete_snapshot');
  const pins = new Map(prior.packages.map((p) => [p.packageId, p]));
  const descriptors = new Map(
    catalog.map((d) => [`${d.manifest.packageId}@${d.manifest.packageVersion}`, d]),
  );
  if (pins.size !== prior.packages.length || (pins.size && !pins.has('core.rbac')))
    refuse('incomplete_snapshot');
  const expectedEdges: Edge[] = [];
  for (const pin of prior.packages) {
    budget.step();
    const d = descriptors.get(`${pin.packageId}@${pin.version}`);
    if (!d) refuse('incomplete_snapshot');
    for (const dep of d.manifest.dependencies) {
      budget.step();
      if (
        !pins.has(dep.packageId) ||
        !satisfiesRange(pins.get(dep.packageId)?.version ?? '', dep.range)
      )
        refuse('incomplete_snapshot');
      expectedEdges.push({
        owner: pin.packageId,
        dependency: dep.packageId,
        optional: dep.optional,
      });
    }
  }
  const actualEdges = new Map(prior.edges.map((e) => [edgeKey(e), e]));
  if (
    actualEdges.size !== prior.edges.length ||
    expectedEdges.length !== actualEdges.size ||
    expectedEdges.some((e) => actualEdges.get(edgeKey(e))?.optional !== e.optional)
  )
    refuse('incomplete_snapshot');
  for (const root of prior.roots) {
    budget.step();
    const pin = pins.get(root.packageId);
    if (!pin || !satisfiesRange(pin.version, root.range)) refuse('incomplete_snapshot');
  }
  const registryKeys = new Set<string>();
  for (const r of prior.registry) {
    budget.step();
    const key = `${r.namespace}:${r.key}`;
    const d = descriptors.get(`${r.owner}@${r.version}`);
    if (
      registryKeys.has(key) ||
      r.generation > prior.generation ||
      pins.get(r.owner)?.version !== r.version ||
      !d ||
      d.artifact !== r.artifact ||
      d.provenance !== r.provenance ||
      !d.manifest.claims.some(
        (c) =>
          c.namespace === r.namespace &&
          c.key === r.key &&
          c.implementation === r.implementation &&
          c.slot === r.slot &&
          c.alias === r.alias,
      )
    )
      refuse('incomplete_snapshot');
    registryKeys.add(key);
  }
  // Contributions may have been explicitly withdrawn. Installed infrastructure cannot be absent.
  for (const pin of prior.packages) {
    const descriptor = descriptors.get(`${pin.packageId}@${pin.version}`)!;
    for (const claim of descriptor.manifest.claims) {
      budget.step();
      if (
        !isRemovableContribution(claim.namespace) &&
        !registryKeys.has(`${claim.namespace}:${claim.key}`)
      )
        refuse('incomplete_snapshot');
    }
  }
}

/** Iterative DFS calculates longest paths after child completion; shared vertices enter once. */
function graphDepth(state: SearchState, budget: ResolutionBudget): void {
  const adjacency = new Map<string, string[]>();
  for (const edge of state.edges) {
    budget.step();
    const children = adjacency.get(edge.owner) ?? [];
    children.push(edge.dependency);
    adjacency.set(edge.owner, children);
  }
  const colors = new Map<string, number>();
  const depth = new Map<string, number>();
  for (const root of [...state.selected.keys()].sort(asciiCompare)) {
    if (colors.get(root) === 2) continue;
    const stack: { id: string; next: number }[] = [{ id: root, next: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (!colors.has(top.id)) {
        budget.step();
        colors.set(top.id, 1);
      }
      const children = adjacency.get(top.id) ?? [];
      const child = children[top.next];
      if (child !== undefined) {
        budget.step();
        top.next++;
        if (colors.get(child) === 1) refuse('cycle');
        if (colors.get(child) !== 2) {
          checkLimit('graph_depth', stack.length + 1, 'resolution');
          stack.push({ id: child, next: 0 });
        }
      } else {
        budget.step();
        let n = 1;
        for (const c of children) {
          budget.step();
          n = Math.max(n, 1 + (depth.get(c) ?? 0));
        }
        checkLimit('graph_depth', n, 'resolution');
        depth.set(top.id, n);
        colors.set(top.id, 2);
        stack.pop();
      }
    }
  }
}

function resolve(
  catalog: readonly CatalogDescriptor[],
  env: PackageEnvelope,
  budget: ResolutionBudget,
): SearchState {
  const byId = new Map<string, CatalogDescriptor[]>();
  for (const d of catalog) {
    budget.step();
    const versions = byId.get(d.manifest.packageId) ?? [];
    versions.push(d);
    byId.set(d.manifest.packageId, versions);
  }
  for (const [id, choices] of byId) {
    const pinned = env.prior.packages.find((p) => p.packageId === id)?.version;
    choices.sort((a, b) => {
      if ((a.manifest.packageVersion === pinned) !== (b.manifest.packageVersion === pinned))
        return a.manifest.packageVersion === pinned ? -1 : 1;
      return -compareVersionStrings(a.manifest.packageVersion, b.manifest.packageVersion);
    });
  }
  const initial: SearchState = { selected: new Map(), needs: new Map(), edges: [] };
  for (const root of env.roots) {
    const ranges = initial.needs.get(root.packageId) ?? [];
    ranges.push(root.range);
    initial.needs.set(root.packageId, ranges);
  }
  if (!initial.needs.has('core.rbac')) initial.needs.set('core.rbac', ['*']);
  const priorRoots = new Set(env.prior.roots.map((root) => root.packageId));
  // Withdrawing a parent never implicitly uninstalls its previously shared dependencies.
  // Retention is not an exact-version constraint: an active dependant may need a compatible upgrade.
  for (const pin of env.prior.packages)
    if ((pin.optional || !priorRoots.has(pin.packageId)) && !initial.needs.has(pin.packageId))
      initial.needs.set(pin.packageId, ['*']);
  // A frame holds one immutable decision state and a cursor. No recursive search or path explosion.
  type Frame = {
    state: SearchState;
    id: string;
    choices: readonly CatalogDescriptor[];
    next: number;
  };
  const stack: Frame[] = [];
  const failed = new Set<string>();
  let failure: RefusalCode = 'version_conflict';
  const keyOf = (state: SearchState) =>
    [...state.selected]
      .sort(([a], [b]) => asciiCompare(a, b))
      .map(([id, d]) => `${id}@${d.manifest.packageVersion}`)
      .join(',');
  function push(state: SearchState): boolean {
    const id = [...state.needs.keys()].filter((k) => !state.selected.has(k)).sort(asciiCompare)[0];
    if (id === undefined) return false;
    stack.push({ state, id, choices: byId.get(id) ?? [], next: 0 });
    if (!byId.has(id)) failure = 'missing_package';
    return true;
  }
  push(initial);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.next >= frame.choices.length) {
      if (failed.size < 4_096) failed.add(keyOf(frame.state));
      stack.pop();
      continue;
    }
    budget.trial();
    const descriptor = frame.choices[frame.next++];
    const { manifest: m } = descriptor;
    let compatible = true;
    for (const range of frame.state.needs.get(frame.id) ?? []) {
      budget.step();
      if (!satisfiesRange(m.packageVersion, range)) compatible = false;
    }
    for (const key of Object.keys(env.contracts) as (keyof PackageEnvelope['contracts'])[]) {
      budget.step();
      if (!satisfiesRange(env.contracts[key], m.contracts[key])) {
        compatible = false;
        failure = 'unsupported_host_binding';
      }
    }
    if (!compatible) continue;
    const state: SearchState = {
      selected: new Map(frame.state.selected),
      needs: new Map(frame.state.needs),
      edges: [...frame.state.edges],
    };
    checkLimit('selected_packages', state.selected.size + 1, 'resolution');
    budget.step();
    state.selected.set(frame.id, descriptor);
    budget.expansions[frame.id] = (budget.expansions[frame.id] ?? 0) + 1;
    for (const dep of [...m.dependencies].sort((a, b) => asciiCompare(a.packageId, b.packageId))) {
      budget.step();
      state.edges.push({ owner: frame.id, dependency: dep.packageId, optional: dep.optional });
      checkLimit('selected_edges', state.edges.length, 'resolution');
      const ranges = [...(state.needs.get(dep.packageId) ?? []), dep.range];
      state.needs.set(dep.packageId, ranges);
      const assigned = state.selected.get(dep.packageId);
      if (assigned) {
        budget.step();
        if (!satisfiesRange(assigned.manifest.packageVersion, dep.range)) {
          compatible = false;
          break;
        }
      }
    }
    budget.step(); // vertex exit after its dependencies have been examined once in this state
    if (!compatible || failed.has(keyOf(state))) continue;
    if (!push(state)) {
      try {
        graphDepth(state, budget);
        return state;
      } catch (error) {
        if (error instanceof PackageRejection && error.refusal.code === 'cycle') {
          failure = 'cycle';
          continue;
        }
        throw error;
      }
    }
  }
  return refuse(failure);
}

export function planPackages(input: unknown, options: { signal?: AbortSignal } = {}): PackagePlan {
  try {
    const budget = new ResolutionBudget(options.signal);
    budget.step();
    const admission = admitPackageInput(input, budget);
    if (!admission.ok) return admission;
    const { catalog, envelope: env } = admission;
    verifySnapshot(env, catalog, budget);
    if (env.disabled.includes('core.rbac') || env.remove.some((r) => r.owner === 'core.rbac'))
      refuse('mandatory_package');
    const state = resolve(catalog, env, budget);
    for (const disabled of env.disabled) {
      budget.step();
      if (!state.selected.has(disabled)) refuse('incomplete_snapshot');
      if (state.edges.some((e) => e.dependency === disabled)) refuse('required_dependency');
    }
    const selected = [...state.selected.values()].sort((a, b) =>
      asciiCompare(a.manifest.packageId, b.manifest.packageId),
    );
    const registry = stageRegistry(selected, env, budget);
    const roots = [
      ...new Map(env.roots.map((r) => [`${r.packageId}@${r.range}`, r])).values(),
    ].sort((a, b) => asciiCompare(a.packageId, b.packageId) || asciiCompare(a.range, b.range));
    const packages = selected.map((d) => ({
      packageId: d.manifest.packageId,
      version: d.manifest.packageVersion,
      optional:
        !roots.some((r) => r.packageId === d.manifest.packageId) &&
        d.manifest.packageId !== 'core.rbac' &&
        !state.edges.some((e) => e.dependency === d.manifest.packageId && !e.optional),
    }));
    const old = new Map(env.prior.packages.map((p) => [p.packageId, p.version]));
    return freeze({
      ok: true,
      published: false,
      expectedRevision: env.prior.revision,
      expectedGeneration: env.prior.generation,
      candidate: {
        tenantId: env.tenantId,
        revision: env.prior.revision + 1,
        generation: env.prior.generation + 1,
        roots,
        packages,
        edges: state.edges.sort((a, b) => asciiCompare(edgeKey(a), edgeKey(b))),
        registry,
      },
      impact: {
        added: packages.filter((p) => !old.has(p.packageId)).map((p) => p.packageId),
        removed: env.prior.packages
          .filter((p) => !state.selected.has(p.packageId))
          .map((p) => p.packageId)
          .sort(asciiCompare),
        changed: packages
          .filter((p) => old.has(p.packageId) && old.get(p.packageId) !== p.version)
          .map((p) => p.packageId),
        disabled: [...new Set(env.disabled)].sort(asciiCompare),
      },
      counters: {
        candidate_trials: budget.candidate_trials,
        resolution_steps: budget.resolution_steps,
        expansions: { ...budget.expansions },
      },
    });
  } catch (error) {
    if (error instanceof PackageRejection) return error.refusal;
    throw error;
  }
}
