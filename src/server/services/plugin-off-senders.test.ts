import { expect, it } from 'vitest';
import {
  doorFollowUpKeepsSending,
  notificationKeepsSending,
  reminderKeepsSending,
  summarizeOffSenders,
} from './plugin-off-senders';

const reminder = {
  enabled: true,
  stages: [{ key: 'confirmation' }],
  channels: [{ channel: 'whatsapp', accountId: 'fixture-wa' }],
  channel: 'telegram',
  accountId: 'fixture-tg',
};
const door = { kind: 'form', active: true, followUp: { enabled: true } };

it('uses each existing worker predicate for labels and the confirmed sender count', () => {
  for (const [config, keepsSending, confirmed] of [
    [reminder, true, 1],
    [{ ...reminder, enabled: false }, false, 0],
    [{ ...reminder, stages: [{ key: 'confirmation', enabled: false }] }, false, 0],
    [{ ...reminder, stages: [] }, false, 0],
    [{ ...reminder, channels: [], channel: 'whatsapp', accountId: 'legacy-fixture' }, true, 1],
  ] as const) {
    expect(reminderKeepsSending({ enabled: config.enabled, stages: config.stages })).toBe(
      keepsSending,
    );
    expect(summarizeOffSenders(['whatsapp'], { reminder: config }).whatsapp.confirmed).toBe(
      confirmed,
    );
  }

  for (const item of [
    door,
    { ...door, active: false },
    { ...door, followUp: { enabled: false } },
  ]) {
    const keepsSending = item.active && item.followUp.enabled;
    expect(doorFollowUpKeepsSending(item)).toBe(keepsSending);
    expect(summarizeOffSenders(['whatsapp'], { doors: [item] }).whatsapp.confirmed).toBe(
      Number(keepsSending),
    );
  }

  const rules = [
    { channel: 'whatsapp', enabled: true },
    { channel: 'whatsapp', enabled: false },
    { channel: 'telegram', enabled: true },
  ];
  expect(rules.map(notificationKeepsSending)).toEqual([true, false, true]);
  expect(summarizeOffSenders(['whatsapp', 'telegram'], { rules })).toEqual({
    whatsapp: { confirmed: 1, flowsMaySend: false },
    telegram: { confirmed: 1, flowsMaySend: false },
  });
});

it('shows a separate qualified flow warning without counting the flow as a sender', () => {
  expect(
    summarizeOffSenders(['whatsapp'], {
      flows: [JSON.stringify([{ type: 'channel', data: { channel: 'whatsapp' } }])],
    }),
  ).toEqual({ whatsapp: { confirmed: 0, flowsMaySend: true } });
});
