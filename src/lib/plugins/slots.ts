export type PluginSlot = 'settings.plugins' | 'plugins.controlCenter';

export interface SlotDefinition {
  /** Human-readable label for diagnostics. */
  label: string;
}

export const SLOT_DEFINITIONS: Record<PluginSlot, SlotDefinition> = {
  'settings.plugins': { label: 'Settings → Plugins' },
  'plugins.controlCenter': { label: 'Plugins control center' },
};

const ALL_SLOTS = new Set<string>(Object.keys(SLOT_DEFINITIONS));

export function isPluginSlot(value: string): value is PluginSlot {
  return ALL_SLOTS.has(value);
}
