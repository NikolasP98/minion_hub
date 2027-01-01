import type { ModuleId } from './availability';

export const APPS = {
  clinic: ['finances', 'stock', 'pos', 'sales', 'scheduling', 'team', 'crm', 'ads'],
  extras: ['memberships', 'support'],
} as const satisfies Record<string, readonly ModuleId[]>;

export const NO_APP_MODULES = [
  'workforce',
  'pulse',
  'teamSettings',
  // Composes POS and Scheduling, so it inherits their Clinic requirement.
  'posAppointments',
  // Inherits Clinic through Finances.
  'susii',
] as const satisfies readonly ModuleId[];

type AppId = keyof typeof APPS;
const moduleApps = new Map<string, AppId>();
for (const app of Object.keys(APPS) as AppId[]) {
  for (const moduleId of APPS[app]) moduleApps.set(moduleId, app);
}

export function appOfModule(moduleId: string): AppId | null {
  return moduleApps.get(moduleId) ?? null;
}
