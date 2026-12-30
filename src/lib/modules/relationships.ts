/** Declarative contracts only. Existing transports and scoped services own execution. */
export interface ModuleRelationships {
  publishes?: readonly { id: string; version: number }[];
  subscribes?: readonly { event: string; version: number; required: boolean }[];
  capabilities?: readonly { id: string; version: number; mode: 'query' | 'command' }[];
  consumes?: readonly { id: string; version: number; required: boolean }[];
}

/** A missing optional provider degrades the feature; required or incompatible contracts refuse. */
export function admitRelationships(
  consumer: ModuleRelationships,
  providers: readonly ModuleRelationships[],
): { available: boolean; missing: string[] } {
  const capabilities = providers.flatMap((p) => p.capabilities ?? []);
  const events = providers.flatMap((p) => p.publishes ?? []);
  const missing: string[] = [];
  for (const need of consumer.consumes ?? []) {
    if (need.required && !capabilities.some((c) => c.id === need.id && c.version === need.version))
      missing.push(need.id);
  }
  for (const need of consumer.subscribes ?? []) {
    if (need.required && !events.some((c) => c.id === need.event && c.version === need.version))
      missing.push(need.event);
  }
  return { available: missing.length === 0, missing };
}
