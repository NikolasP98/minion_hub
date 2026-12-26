import { z } from 'zod';
import { repeatedGroups, type RepeatedGroup } from '$lib/clinic/repeated-records';

const field = z.string().trim().max(400);
const date = z.union([z.literal(''), z.iso.date()]);
function rows(group: RepeatedGroup) {
  const keys = repeatedGroups[group];
  const row = z
    .object(
      Object.fromEntries(
        keys.map((key) => [key, key === 'startedOn' || key === 'endedOn' ? date : field]),
      ),
    )
    .strict();
  return z.array(row.refine((item) => Boolean(item[keys[0]]), 'Description required')).max(30);
}

export const repeatedRecordsSchema = z
  .object({
    allergies: rows('allergies').optional(),
    nutrition: rows('nutrition').optional(),
    hospitalizations: rows('hospitalizations').optional(),
    substanceUse: rows('substanceUse').optional(),
    diagnoses: rows('diagnoses').optional(),
  })
  .strict();
