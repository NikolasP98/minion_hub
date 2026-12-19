/** Saved automatic Funnel metadata has no verified source channel. */
export function visibleFunnelFields(
  fields: Record<string, unknown>,
  instagramOff: boolean,
): Record<string, unknown> {
  const funnel = fields._funnel as { auto?: unknown } | undefined;
  if (!instagramOff || !('_funnel' in fields) || funnel?.auto === false) return fields;
  const visible = { ...fields };
  delete visible._funnel;
  return visible;
}
