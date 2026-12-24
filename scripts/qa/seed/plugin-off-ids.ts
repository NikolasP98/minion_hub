import { matrixUuid } from './ids';

export const PLUGINS_OFF_ORG_MATRIX_ID = 'tenancy.org.business.plugins-off';
export const PLUGINS_OFF_ORG = matrixUuid(PLUGINS_OFF_ORG_MATRIX_ID);
export const PLUGIN_PROOF_MODULES = ['crm', 'scheduling', 'flows'] as const;
export const PLUGIN_PROOF_CONVERSATIONS = 51;
export const PLUGIN_PROOF_PERSONAS = {
  aAdmin: 'tenancy.user.owner',
  aMember: 'tenancy.user.manager',
  bAdmin: 'tenancy.user.plugins-off-admin',
  bMember: 'tenancy.user.plugins-off-member',
  bStaff: 'tenancy.user.plugins-off-staff',
  both: 'tenancy.user.plugin-proof-both-orgs',
} as const;

export const PLUGIN_PROOF_ORGS = ['on', 'off'] as const;
export type PluginProofOrg = (typeof PLUGIN_PROOF_ORGS)[number];
export type PluginProofChannel = 'whatsapp' | 'telegram';

export function pluginProofId(org: PluginProofOrg, item: string): string {
  return `plugin-off.${org}.${item}`;
}

export function pluginProofAccount(org: PluginProofOrg, channel: PluginProofChannel): string {
  return `qa-plugin-off-${org}-${channel}`;
}

export function pluginProofChat(
  org: PluginProofOrg,
  channel: PluginProofChannel,
  i: number,
): string {
  const area = org === 'on' ? '202' : '415';
  const line = 100 + i;
  return channel === 'whatsapp'
    ? `1${area}555${line.toString().padStart(4, '0')}@s.whatsapp.net`
    : `9999${area}${line}`;
}
