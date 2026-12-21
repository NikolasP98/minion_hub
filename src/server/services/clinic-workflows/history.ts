import { z } from 'zod';
import { examSchema } from './exam';
import { annotation, instant, limaCalendarDate, reject, text, type ClinicRole } from './clinical';

const paperSchema = z.object({
  reference: annotation,
  occurredOn: z.iso.date(),
  occurredAt: z.union([instant, z.literal('')]),
  summary: annotation,
  measures: examSchema.optional(),
  stated: z.number().int().nonnegative().max(999_999_999),
  computed: z.number().int().nonnegative().max(999_999_999),
  submit: z.boolean(),
});
const correctionSchema = z.object({ reason: annotation, previous: paperSchema, next: paperSchema });
export const historyCommand = z.discriminatedUnion('type', [
  paperSchema.extend({ type: z.literal('transcribe') }),
  z.object({ type: z.literal('reconcile'), reason: annotation }),
  paperSchema.extend({ type: z.literal('correct-paper'), correction: annotation }),
]);
export const historyState = z.object({
  record: paperSchema.nullable(),
  reconciliation: text,
  corrections: z.array(correctionSchema).default([]),
});
type History = z.infer<typeof historyState>;
export const newHistory = (): History => ({ record: null, reconciliation: '', corrections: [] });

export function evolveHistory(
  state: History,
  command: z.infer<typeof historyCommand>,
  role: ClinicRole,
  ownsCapture = false,
): History {
  if (command.type === 'reconcile') {
    if (
      !['doctor', 'cashier', 'commercial', 'clinic-admin', 'administrative-assistant'].includes(
        role,
      ) ||
      !state.record?.submit ||
      state.reconciliation
    )
      return reject('historical-reconciliation');
    return { ...state, reconciliation: command.reason };
  }
  if (
    command.type === 'transcribe' &&
    (role !== 'digitizer' || !ownsCapture || state.record?.submit)
  )
    return reject('historical-transcription');
  if (
    command.type === 'correct-paper' &&
    (!state.record?.submit ||
      !command.submit ||
      !(role === 'doctor' || (role === 'digitizer' && ownsCapture)))
  )
    return reject('historical-correction');
  if (command.occurredAt && limaCalendarDate(command.occurredAt) !== command.occurredOn)
    return reject('historical-date');
  const record = paperSchema.parse(command);
  if (command.type === 'correct-paper' && state.record) {
    return {
      record,
      reconciliation: '',
      corrections: [
        ...state.corrections,
        { reason: command.correction, previous: state.record, next: record },
      ],
    };
  }
  return { ...state, record };
}
