const account = { channel: 'whatsapp', accountId: 'synthetic-wa' };
const reminder = {
  enabled: true,
  stages: [{ key: 'confirmation', enabled: true }],
  channels: [account],
  channel: 'telegram',
  accountId: 'synthetic-legacy-tg',
};

export const waSenderFixtures = {
  reminders: [
    { config: reminder, stillSends: true },
    { config: { ...reminder, enabled: false }, stillSends: false },
    {
      config: { ...reminder, stages: [{ key: 'confirmation', enabled: false }] },
      stillSends: false,
    },
    { config: { ...reminder, channels: [], ...account }, stillSends: true },
  ],
  rules: [
    {
      id: 'synthetic-active-wa',
      name: 'Synthetic active rule',
      channel: 'whatsapp',
      enabled: true,
    },
    {
      id: 'synthetic-inactive-wa',
      name: 'Synthetic inactive rule',
      channel: 'whatsapp',
      enabled: false,
    },
  ],
  flow: { type: 'channel', data: { channel: 'whatsapp', label: 'Synthetic Off flow' } },
};
