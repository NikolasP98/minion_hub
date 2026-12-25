export const repeatedGroups = {
  allergies: ['substance', 'reaction', 'severity', 'observation'],
  nutrition: ['habit', 'frequency', 'observation'],
  hospitalizations: ['reason', 'facility', 'startedOn', 'endedOn', 'observation'],
  substanceUse: ['type', 'name', 'frequency', 'amount', 'observation'],
  diagnoses: ['description', 'code', 'type', 'observation'],
} as const;

export type RepeatedGroup = keyof typeof repeatedGroups;
export type RepeatedField = (typeof repeatedGroups)[RepeatedGroup][number];
export type RepeatedRecords = Partial<Record<RepeatedGroup, Record<string, string>[]>>;
