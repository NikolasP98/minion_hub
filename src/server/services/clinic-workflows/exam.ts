import { z } from 'zod';
import { examFields, vitalFields } from '$lib/clinic/exam-fields';

const integer = new Set<string>(['systolic', 'diastolic', 'heart_rate', 'respiratory_rate']);
const bounded = new Set<string>([
  'upper_abdominal',
  'middle_abdominal',
  'lower_abdominal',
  'limb',
  'glans',
]);

export const examSchema = z
  .partialRecord(z.enum(examFields), z.string().trim().min(1).max(120))
  .superRefine((exam, ctx) => {
    if (Boolean(exam.systolic) !== Boolean(exam.diastolic)) {
      ctx.addIssue({ code: 'custom', message: 'blood-pressure-pair' });
    }
    for (const key of vitalFields) {
      const value = exam[key];
      if (!value) continue;
      const canonical = value.replace(',', '.');
      const number = Number(canonical);
      const format = integer.has(key) ? /^\d{1,10}$/ : /^\d{1,10}(\.\d{1,2})?$/;
      if (
        !format.test(canonical) ||
        number >= 10_000_000_000 ||
        (key !== 'temperature' && number <= 0) ||
        (bounded.has(key) && number > 9999.99)
      ) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'exam-number' });
      }
    }
    for (const [key, value] of Object.entries(exam)) {
      if (value?.includes('\u0000'))
        ctx.addIssue({ code: 'custom', path: [key], message: 'exam-text' });
    }
  })
  .transform((exam) => {
    for (const key of vitalFields) {
      if (exam[key]) exam[key] = exam[key].replace(',', '.');
    }
    return exam;
  });
