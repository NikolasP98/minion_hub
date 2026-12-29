import { legacyServerIdFor } from '../gateway-bootstrap';
import type { SeedContext } from './db';
import { matrixUuid, personaEmail } from './ids';
import {
  PLUGINS_OFF_ORG,
  PLUGIN_PROOF_CONVERSATIONS,
  PLUGIN_PROOF_MODULES,
  PLUGIN_PROOF_ORGS,
  PLUGIN_PROOF_PERSONAS,
  pluginProofAccount,
  pluginProofChat,
  pluginProofId,
} from './plugin-off-ids';
import { ORG_BUSINESS } from './tenancy';

export async function seed({ sql, register, now }: SeedContext): Promise<void> {
  for (const side of PLUGIN_PROOF_ORGS) {
    const primary = side === 'on';
    const orgId = primary ? ORG_BUSINESS : PLUGINS_OFF_ORG;
    const prefix = primary ? 'QA-ON' : 'QA-OFF';
    const key = (item: string) => pluginProofId(side, item);
    const uuid = (item: string) => matrixUuid(key(item));
    const waAccount = pluginProofAccount(side, 'whatsapp');
    const tgAccount = pluginProofAccount(side, 'telegram');
    const legacyServerId = legacyServerIdFor(orgId, primary);
    const memberEmail = personaEmail(
      primary ? PLUGIN_PROOF_PERSONAS.aMember : PLUGIN_PROOF_PERSONAS.bMember,
    );
    const [member] = await sql<
      { id: string }[]
    >`select id from profiles where email = ${memberEmail}`;
    if (!member) throw new Error(`Missing plugin proof member for ${side}`);

    for (const module of PLUGIN_PROOF_MODULES) {
      await sql`insert into app_modules (org_id, module_id, enabled) values (${orgId}, ${module}, true)
        on conflict (org_id, module_id) do update set enabled = true`;
      register(key(`module.${module}`), {
        table: 'app_modules',
        where: { org_id: orgId, module_id: module },
      });
    }
    if (!primary) {
      for (const [role, module, view, manage] of [
        ['admin', 'settings', true, true],
        ['admin', 'users', true, true],
        ['manager', 'crm', true, false],
        ['staff', 'crm', false, false],
      ] as const) {
        await sql`insert into permission_rules (org_id, role_key, module, can_view, can_manage)
          values (${orgId}, ${role}, ${module}, ${view}, ${manage})
          on conflict (org_id, role_key, module) do update set can_view = excluded.can_view, can_manage = excluded.can_manage`;
      }
    }

    const contactId = uuid('contact');
    await sql`insert into crm_contacts (id, org_id, display_name, owner_id, source)
      values (${contactId}, ${orgId}, 'QA Channel Proof Contact', ${member.id}, 'manual')
      on conflict (id) do update set owner_id = excluded.owner_id`;
    register(key('contact'), { table: 'crm_contacts', where: { id: contactId } });

    for (const [channel, accountId, senderName, offset] of [
      ['whatsapp', waAccount, `${prefix}-WA-PEER`, 0],
      ['telegram', tgAccount, 'QA-TG-PEER', 1],
    ] as const) {
      const chatId = pluginProofChat(side, channel, 0);
      await sql`insert into crm_contact_identities (id, org_id, contact_id, channel, external_id, handle)
        values (${uuid(`${channel}.identity`)}, ${orgId}, ${contactId}, ${channel}, ${chatId}, ${senderName})
        on conflict (org_id, channel, external_id) do update set contact_id = excluded.contact_id, handle = excluded.handle`;
      register(key(`${channel}.identity`), {
        table: 'crm_contact_identities',
        where: { id: uuid(`${channel}.identity`) },
      });
      await sql`insert into user_identities (id, user_id, provider, kind, external_id, display_name, verified_at)
        values (${uuid(`${channel}.user-identity`)}, ${member.id}, ${channel}, 'channel', ${chatId}, ${senderName}, ${now.getTime()})
        on conflict (provider, external_id) do update set user_id = excluded.user_id, display_name = excluded.display_name`;

      // Strictly interleave channels so a filter applied after LIMIT cannot produce a full page.
      const rows = Array.from({ length: PLUGIN_PROOF_CONVERSATIONS }, (_, i) => {
        const peer = pluginProofChat(side, channel, i);
        return {
          id: uuid(`${channel}.message.${i}`),
          client_id: `qa-plugin-off-${side}-${channel}-${i}`,
          org_id: orgId,
          gateway_id: legacyServerId,
          direction: 'inbound',
          channel,
          account_id: accountId,
          chat_id: peer,
          sender_id: peer,
          sender_name: `${senderName}-${i}`,
          content: `Synthetic message ${i}`,
          occurred_at: new Date(now.getTime() - (i * 2 + offset) * 60_000),
        };
      });
      await sql`insert into messages ${sql(rows)}
        on conflict (org_id, client_id) do update set occurred_at = excluded.occurred_at`;
      register(key(`${channel}.messages`), { table: 'messages', where: { id: rows[0].id } });
    }

    const accounts = [
      { channel: 'whatsapp', accountId: waAccount, label: `${prefix}-WA-ACCOUNT`, paused: false },
      { channel: 'telegram', accountId: tgAccount, label: 'QA-TG-ACCOUNT', paused: false },
    ];
    await sql`insert into crm_settings (org_id, value) values (${orgId}, ${sql.json({ accounts })})
      on conflict (org_id) do update set value = crm_settings.value || excluded.value`;
    register(key('account'), { table: 'crm_settings', where: { org_id: orgId } });

    for (const [variant, enabled, channel, accountId, label] of [
      ['enabled', true, 'whatsapp', waAccount, `${prefix}-WA-RULE-ENABLED`],
      ['disabled', false, 'whatsapp', waAccount, `${prefix}-WA-RULE-DISABLED`],
      ['sibling', true, 'telegram', tgAccount, 'QA-TG-RULE-ENABLED'],
    ] as const) {
      const id = uuid(`rule.${variant}`);
      await sql`insert into notif_rules (id, org_id, name, enabled, trigger_table, trigger_event, channel, account_id, template)
        values (${id}, ${orgId}, ${label}, ${enabled}, 'crm_contacts', 'insert', ${channel}, ${accountId}, 'QA proof template')
        on conflict (id) do update set enabled = excluded.enabled`;
      register(key(`rule.${variant}`), { table: 'notif_rules', where: { id } });
    }

    await sql`insert into sched_reminder_config (org_id, enabled, stages, channel, account_id, channels)
      values (${orgId}, true, ${sql.json([{ key: 'confirmation', enabled: true, recipients: 'client' }])},
        'whatsapp', ${waAccount}, ${sql.json([{ channel: 'whatsapp', accountId: waAccount }])})
      on conflict (org_id) do update set enabled = true, stages = excluded.stages, channels = excluded.channels`;
    register(key('reminders'), { table: 'sched_reminder_config', where: { org_id: orgId } });

    const claimId = uuid('claim');
    await sql`insert into pending_channel_claims (id, user_id, channel, method, channel_user_id, display_name, expires_at)
      values (${claimId}, ${member.id}, 'whatsapp', 'otp', ${pluginProofChat(side, 'whatsapp', 0)},
        ${`${prefix}-WA-CLAIM`}, ${new Date(now.getTime() + 3_600_000)})
      on conflict (id) do update set expires_at = excluded.expires_at, attempts = 0, consumed_at = null`;
    register(key('claim'), { table: 'pending_channel_claims', where: { id: claimId } });

    const doorId = uuid('door');
    await sql`insert into crm_doors (id, org_id, kind, slug, title, active, config, follow_up)
      values (${doorId}, ${orgId}, 'form', ${`qa-plugin-off-${side}`}, 'QA Plugin Proof Door', true, '{}'::jsonb,
        ${sql.json({ enabled: true, accountId: waAccount, delayMinutes: 60, template: 'QA follow-up' })})
      on conflict (id) do update set active = true, follow_up = excluded.follow_up`;
    register(key('door'), { table: 'crm_doors', where: { id: doorId } });
    const submissionId = uuid('door-submission');
    await sql`insert into crm_door_submissions (id, org_id, door_id, contact_id, payload)
      values (${submissionId}, ${orgId}, ${doorId}, ${contactId}, '{}'::jsonb)
      on conflict (id) do nothing`;
    await sql`insert into crm_door_followups (id, org_id, door_id, contact_id, submission_id, status, sent_at)
      values (${uuid('door-follow-up')}, ${orgId}, ${doorId}, ${contactId}, ${submissionId}, 'sent', ${now})
      on conflict (id) do nothing`;

    const flowId = uuid('flow');
    const nodes = [
      {
        id: uuid('flow.handoff'),
        type: 'handoff',
        position: { x: 0, y: 0 },
        data: { label: 'QA Human Handoff', destinations: [], suggestionCount: 3, language: 'en' },
      },
      {
        id: uuid('flow.channel'),
        type: 'channel',
        position: { x: 320, y: 0 },
        data: { label: `${prefix}-WA-NODE`, channel: 'whatsapp', destinations: [] },
      },
    ];
    await sql`insert into flows (id, name, nodes, user_id, tenant_id, created_at, updated_at)
      values (${flowId}, 'QA Plugin Proof Flow', ${JSON.stringify(nodes)}, ${member.id}, ${orgId}, ${now.getTime()}, ${now.getTime()})
      on conflict (id) do update set nodes = excluded.nodes`;
    register(key('flow'), { table: 'flows', where: { id: flowId } });
  }
}
