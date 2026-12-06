/**
 * Dev-time guard for the name unions (`ComboboxName`, `PopoverName`, `ProgressBarName`). The type
 * makes a name key required, but an empty string still type-checks: a literal `''`, a blank i18n
 * message, or a `label ?? ''` bridge. That ships a control with no name, so in dev it is reported
 * as a console error. Returns whether the control has a name (for tests).
 *
 * A type-level ban (`T extends '' ? never : T`) would need `generics` on every component and still
 * miss every runtime blank, which is where real names come from (`m.*()` returns `string`).
 */
export function checkAccessibleName(component: string, names: Record<string, unknown>): boolean {
  const named = Object.values(names).some((v) =>
    typeof v === 'string' ? v.trim() !== '' : v != null,
  );
  if (!named && import.meta.env.DEV) {
    console.error(
      `[${component}] has no accessible name: pass a non-empty ${Object.keys(names).join(' or ')}.`,
    );
  }
  return named;
}
