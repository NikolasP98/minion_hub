export const provisionFlags = [
  ['enableWhatsapp', 'whatsapp'],
  ['enableTelegram', 'telegram'],
  ['enableDiscord', 'discord'],
] as const;

export function skippedProvisionFlags(
  config: Partial<Record<(typeof provisionFlags)[number][0], unknown>>,
  off: readonly string[],
) {
  return provisionFlags.filter(([flag, plugin]) => config[flag] === true && off.includes(plugin));
}
