import { z } from 'zod';
import { clinicLocalIso } from '$lib/clinic/values';
import { examSchema } from './exam';
import { repeatedRecordsSchema } from './repeated-records';

export const clinicRole = z.enum([
  'doctor',
  'cosmetologist',
  'obstetrician',
  'digitizer',
  'closer',
  'commercial',
  'cashier',
  'clinic-admin',
  'administrative-assistant',
]);
export type ClinicRole = z.infer<typeof clinicRole>;
export type ClinicalActor = {
  role: ClinicRole;
  profile: string;
  initialCosmetology: boolean;
  cosmetologyProducts: string[];
};

export const key = z.string().min(1).max(80);
export const text = z.string().trim().max(4000);
export const annotation = text.min(1);
export const limaCalendarDate = (date: string) => clinicLocalIso(date).slice(0, 10);
export const instant = z.iso.datetime({ offset: true });
const noteSchema = z.object({
  at: instant,
  reason: annotation,
  history: text,
  retireHistory: z.boolean(),
  examination: text,
  measures: examSchema.optional(),
  diagnosis: text,
  repeated: repeatedRecordsSchema.optional(),
  treatmentPlan: text,
});
const consultationSchema = noteSchema.extend({ profile: key, finalized: z.boolean() });
const procedureSchema = z.object({
  reference: key,
  product: key,
  at: instant,
  profile: key,
  role: clinicRole,
});
const controlSchema = z.object({
  id: key,
  scheduled: instant,
  status: z.enum(['scheduled', 'completed', 'cancelled', 'no-show']),
  attendedAt: instant.optional(),
  evolution: text.optional(),
  examination: text.optional(),
  measures: examSchema.optional(),
  treatmentPlan: text.optional(),
  dispositionReason: text.optional(),
  clinician: key.optional(),
  reschedules: z.array(
    z.object({
      previous: instant,
      next: instant,
      reason: annotation,
      profile: key,
      changedAt: instant,
    }),
  ),
  procedures: z.array(procedureSchema),
});
export const clinicalState = z.object({
  consultation: consultationSchema.nullable(),
  carriedDraft: z
    .object({ sourceVersion: key, reason: text, history: text, examination: text, diagnosis: text })
    .optional(),
  initialProcedures: z.array(procedureSchema).default([]),
  controls: z.array(controlSchema),
  corrections: z.array(
    z.object({
      reason: annotation,
      profile: key,
      at: instant,
      previous: consultationSchema,
      next: consultationSchema,
    }),
  ),
});
export type Clinical = z.infer<typeof clinicalState>;
export const clinicalCommand = z.discriminatedUnion('type', [
  z.object({ type: z.literal('consultation'), note: noteSchema, finish: z.boolean() }),
  z.object({ type: z.literal('correction'), note: noteSchema, reason: annotation }),
  z.object({ type: z.literal('schedule'), id: key, at: instant }),
  z.object({ type: z.literal('reschedule'), id: key, at: instant, reason: annotation }),
  z.object({
    type: z.literal('complete'),
    id: key,
    arrivalId: z.uuid().optional(),
    at: instant,
    evolution: annotation,
    examination: text,
    measures: examSchema.optional(),
    treatmentPlan: text,
  }),
  z.object({
    type: z.literal('disposition'),
    id: key,
    status: z.enum(['cancelled', 'no-show']),
    reason: annotation,
  }),
  z.object({
    type: z.literal('procedure'),
    id: key,
    reference: key,
    at: z.union([instant, z.literal('now')]),
    saleId: z.uuid().optional(),
  }),
]);

export const newClinical = (): Clinical => ({
  consultation: null,
  initialProcedures: [],
  controls: [],
  corrections: [],
});
export class ClinicRuleError extends Error {}
export const reject = (code: string): never => {
  throw new ClinicRuleError(code);
};
const earlier = (date: string, than: string) => Date.parse(date) < Date.parse(than);

type ProcedureProof = {
  product: string;
  fullyPaid: boolean;
  evaluationRequired: boolean;
  evaluationApproved: boolean;
  doctorFirst: boolean;
  used?: number;
};

export function evolveClinical(
  current: Clinical,
  command: z.infer<typeof clinicalCommand>,
  actor: ClinicalActor,
  now: string,
  proof?: ProcedureProof,
): Clinical {
  const state = structuredClone(current);
  const clinical = ['doctor', 'cosmetologist', 'obstetrician'].includes(actor.role);
  if (!clinical) return reject('role');
  const mayStart =
    actor.role === 'doctor' || (actor.role === 'cosmetologist' && actor.initialCosmetology);
  if (command.type === 'consultation' || command.type === 'correction') {
    const previous = state.consultation;
    const isCorrection = command.type === 'correction';
    if (isCorrection && (actor.role !== 'doctor' || !previous?.finalized || !command.reason.trim()))
      return reject('correction');
    if (
      !isCorrection &&
      (!mayStart || previous?.finalized || (previous && previous.profile !== actor.profile))
    )
      return reject('consultation');
    if (earlier(now, command.note.at)) return reject('date');
    if (
      isCorrection &&
      previous &&
      Date.parse(previous.at) !== Date.parse(command.note.at) &&
      (state.controls.length || state.initialProcedures.length)
    )
      return reject('control-date');
    const next = {
      ...command.note,
      measures: command.note.measures ?? previous?.measures,
      history: command.note.retireHistory ? '' : command.note.history || previous?.history || '',
      repeated: command.note.repeated
        ? { ...previous?.repeated, ...command.note.repeated }
        : previous?.repeated,
      profile: previous?.profile ?? actor.profile,
      finalized: command.type === 'correction' || command.finish,
    };
    if (next.finalized && !next.diagnosis && !next.repeated?.diagnoses?.length)
      return reject('diagnosis');
    if (isCorrection && previous)
      state.corrections.push({
        reason: command.reason,
        profile: actor.profile,
        at: now,
        previous,
        next,
      });
    return { ...state, consultation: next };
  }

  if (!state.consultation?.finalized) return reject('consultation-required');
  const control = state.controls.find((record) => record.id === command.id);
  if (command.type === 'schedule') {
    if (control || earlier(command.at, now)) return reject('schedule');
    state.controls.push({
      id: command.id,
      scheduled: command.at,
      status: 'scheduled',
      reschedules: [],
      procedures: [],
    });
    return state;
  }
  if (command.type === 'procedure') {
    const at = command.at === 'now' ? now : command.at;
    const initial = command.id === 'initial';
    if (initial && (actor.role !== 'doctor' || actor.profile !== state.consultation.profile))
      return reject('procedure-initial-doctor');
    if (
      initial &&
      ((proof?.used ?? 0) > 0 || limaCalendarDate(at) !== limaCalendarDate(state.consultation.at))
    )
      return reject('procedure-initial-day');
    const encounter = initial
      ? { at: state.consultation.at, procedures: state.initialProcedures }
      : control?.status === 'completed' && control.attendedAt
        ? { at: control.attendedAt, procedures: control.procedures }
        : null;
    if (!encounter) return reject('control-required');
    if (
      earlier(at, encounter.at) ||
      earlier(now, at) ||
      !proof?.fullyPaid ||
      (proof.evaluationRequired && !proof.evaluationApproved)
    )
      return reject('procedure-eligibility');
    if (
      actor.role === 'cosmetologist' &&
      !proof.doctorFirst &&
      !actor.cosmetologyProducts.includes(proof.product)
    )
      return reject('doctor-first');
    if (encounter.procedures.some((row) => row.reference === command.reference))
      return reject('procedure-duplicate');
    encounter.procedures.push({
      reference: command.reference,
      product: proof.product,
      at,
      profile: actor.profile,
      role: actor.role,
    });
    return state;
  }
  if (!control) return reject('control-required');
  if (control.status !== 'scheduled') return reject('control-closed');
  switch (command.type) {
    case 'reschedule':
      if (
        !command.reason.trim() ||
        earlier(command.at, now) ||
        Date.parse(command.at) === Date.parse(control.scheduled)
      )
        return reject('reschedule');
      control.reschedules.push({
        previous: control.scheduled,
        next: command.at,
        reason: command.reason,
        profile: actor.profile,
        changedAt: now,
      });
      control.scheduled = command.at;
      break;
    case 'complete':
      if (
        earlier(command.at, state.consultation.at) ||
        earlier(now, command.at) ||
        (command.treatmentPlan && !mayStart)
      )
        return reject('complete');
      Object.assign(control, {
        status: 'completed',
        attendedAt: command.at,
        clinician: actor.profile,
        evolution: command.evolution,
        examination: command.examination,
        measures: command.measures,
        treatmentPlan: command.treatmentPlan,
      });
      break;
    case 'disposition':
      if (command.status === 'no-show' && earlier(now, control.scheduled))
        return reject('no-show-date');
      control.status = command.status;
      control.dispositionReason = command.reason;
      break;
  }
  return state;
}
