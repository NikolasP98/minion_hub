import { z } from 'zod';
import { examSchema } from './exam';
import { annotation, instant, limaCalendarDate, reject, text, type ClinicRole } from './clinical';

const cents = z.number().int().nonnegative().max(999_999_999);
const paperEntry = z.object({
  kind: z.enum(['control', 'treatment', 'purchase', 'payment', 'refund', 'reversal']),
  reference: annotation,
  date: z.union([z.iso.date(), z.literal('')]),
  amount: cents,
});
export function documentTotals(entries: z.infer<typeof paperEntry>[]) {
  const sum = (kind: z.infer<typeof paperEntry>['kind']) =>
    entries
      .filter((entry) => entry.kind === kind)
      .reduce((total, entry) => total + entry.amount, 0);
  return {
    charges: sum('purchase'),
    paid: sum('payment'),
    refunds: sum('refund'),
    reversals: sum('reversal'),
  };
}

const paperSchema = z.object({
  reference: annotation,
  occurredOn: z.iso.date(),
  occurredAt: z.union([instant, z.literal('')]),
  summary: text,
  documentType: text.optional(),
  folderReference: text.optional(),
  entries: z.array(paperEntry).max(100).default([]),
  measures: examSchema.optional(),
  stated: z.number().int().nonnegative().max(999_999_999),
  computed: cents,
  computedEvidence: z.boolean().default(false),
  submit: z.boolean(),
});
const paperInput = paperSchema
  .omit({ computed: true, computedEvidence: true })
  .extend({ summary: annotation });
const correctionSchema = z.object({ reason: annotation, previous: paperSchema, next: paperSchema });
export const historyCommand = z.discriminatedUnion('type', [
  paperInput.extend({ type: z.literal('transcribe') }),
  z.object({ type: z.literal('reconcile'), reason: annotation }),
  paperInput.extend({ type: z.literal('correct-paper'), correction: annotation }),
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
  if (command.type === 'reconcile') return reject('historical-reconciliation');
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
  const entries = command.entries ?? [];
  if (entries.some((entry) => ['control', 'treatment'].includes(entry.kind) && entry.amount !== 0))
    return reject('historical-documentary-amount');
  const totals = documentTotals(entries);
  const computed = totals.charges - totals.refunds;
  if (computed < 0 || !cents.safeParse(computed).success)
    return reject('historical-documentary-amount');
  const record = paperSchema.parse({
    ...command,
    entries,
    computed,
    computedEvidence: entries.some((entry) => entry.kind === 'purchase'),
  });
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
