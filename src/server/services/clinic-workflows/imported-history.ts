import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { examFields } from '$lib/clinic/exam-fields';
import type { CoreTx } from '$server/db/with-org-core';

const historyEvent = z.object({
  kind: z.enum(['consultation', 'control']),
  reference: z.string(),
  consultation: z.string(),
  at: z.string().nullable(),
  status: z.string().nullable(),
});

const archiveFolder = z
  .object({
    code: z.string().nullable(),
    physicalCode: z.string().nullable(),
    location: z.string().nullable(),
  })
  .nullable();

const importedHistory = z.object({
  snapshotAt: z.string(),
  folder: archiveFolder,
  events: z.array(historyEvent),
  truncated: z.boolean(),
  canOpenDetail: z.boolean(),
});

export async function readImportedHistory(tx: CoreTx, caseId: string, owner?: string) {
  const [row] = await tx.execute<{ history: unknown }>(sql`
    select public.clinic_imported_history_with_access(${caseId}::uuid, ${owner ?? null}::uuid) history`);
  return row?.history == null ? null : importedHistory.parse(row.history);
}

export const archivedEntry = z
  .string()
  .regex(/^(?:consultation|control):[1-9]\d{0,18}$/)
  .transform((value) => {
    const [kind, reference] = value.split(':');
    return { kind: historyEvent.shape.kind.parse(kind), reference };
  });
export type ArchivedEntry = z.output<typeof archivedEntry>;

const archivedAntecedent = z.object({
  field: z.enum([
    'alcohol',
    'tabaco',
    'actividad_fisica',
    'consumo_agua',
    'horas_sueno',
    'antecedentes_patologicos',
    'antecedentes_quirurgicos',
    'medicacion_actual',
    'alergias',
    'sustancias',
    'alimentarios',
    'hospitalizaciones',
  ]),
  reference: z.string(),
  retired: z.boolean(),
  value: z.string().nullable(),
  rows: z
    .array(
      z.object({
        sustancia: z.string().optional(),
        reaccion: z.string().optional(),
        gravedad: z.string().optional(),
        observacion: z.string().optional(),
        tipo_sustancia: z.string().optional(),
        nombre_sustancia: z.string().optional(),
        frecuencia: z.string().optional(),
        cantidad: z.string().optional(),
        tipo_habito: z.string().optional(),
        motivo: z.string().optional(),
        centro: z.string().optional(),
        fecha_inicio: z.iso.date().optional().catch(undefined),
        fecha_fin: z.iso.date().optional().catch(undefined),
      }),
    )
    .nullable(),
});

const archivedEncounter = z.object({
  event: historyEvent,
  snapshotAt: z.string(),
  narrative: z.object({
    motivo_consulta: z.string().optional(),
    motivo_control: z.string().optional(),
    evolucion: z.string().optional(),
    hallazgos: z.string().optional(),
    indicaciones: z.string().optional(),
    // PostgreSQL's date range includes infinity and years outside the ISO field.
    proximo_control_sugerido: z.iso.date().optional().catch(undefined),
  }),
  examination: z.string().nullable(),
  measurements: z.partialRecord(z.enum(examFields), z.string()),
  recommendations: z.array(
    z.object({
      reference: z.string(),
      label: z.string().nullable(),
      estado: z.string().optional(),
      observacion: z.string().optional(),
      motivo_no_aceptacion: z.string().optional(),
    }),
  ),
  performed: z.array(
    z.object({
      reference: z.string(),
      recommendation: z.string().nullable(),
      label: z.string().nullable(),
      occurred: z.iso.datetime({ offset: true }).nullish().catch(undefined),
      session: z.string().nullable(),
      observation: z.string().nullable(),
    }),
  ),
  antecedents: z.array(archivedAntecedent),
  antecedentChanges: z.array(archivedAntecedent.shape.field),
  priorAntecedents: z.array(archivedAntecedent),
  firstConsultation: z.boolean(),
  latestMeasurements: z.partialRecord(
    z.enum(examFields),
    z.object({
      value: z.string(),
      kind: historyEvent.shape.kind,
      reference: z.string(),
      at: z.iso.datetime({ offset: true }).nullable().catch(null),
    }),
  ),
  planObservations: z.string().nullable(),
  diagnoses: z.array(
    z.object({
      codigo_cie10: z.string().optional(),
      descripcion: z.string(),
      tipo_diagnostico: z.string().optional(),
      observacion: z.string().optional(),
    }),
  ),
});

const archivedControlPreparation = z.object({
  caseId: z.uuid(),
  grantId: z.uuid(),
  requestId: z.uuid(),
  recordedAt: z.iso.datetime({ offset: true }),
  patientReference: z.string(),
  patient: z.object({
    nombres: z.string(),
    apellidos: z.string(),
    tipo_documento: z.string().optional(),
    numero_documento: z.string().optional(),
  }),
  practitioner: z.object({
    nombres: z.string(),
    apellidos: z.string(),
    tipo_profesional: z.enum(['MEDICO', 'COSMIATRA', 'OBSTETRA']),
    colegiatura: z.string().optional(),
  }),
  folder: archiveFolder,
  encounter: archivedEncounter.pick({
    event: true,
    snapshotAt: true,
    narrative: true,
    examination: true,
    measurements: true,
    recommendations: true,
    performed: true,
    planObservations: true,
  }),
});

export type ArchivedControlPreparation = z.infer<typeof archivedControlPreparation>;

export async function prepareArchivedControl(
  tx: CoreTx,
  caseId: string,
  reference: string,
  approval: string,
  requestId: string,
  owner?: string,
) {
  const [row] = await tx.execute<{ packet: unknown }>(sql`
    select public.clinic_prepare_control_filing(
      ${caseId}::uuid,${owner ?? null}::uuid,${reference},${approval}::uuid,${requestId}::uuid
    ) packet
  `);
  return row?.packet == null ? null : archivedControlPreparation.parse(row.packet);
}

export async function readArchivedEncounter(
  tx: CoreTx,
  caseId: string,
  entry: ArchivedEntry,
  owner?: string,
) {
  const [row] = await tx.execute<{
    encounter: unknown;
    history: unknown;
    filingOffer: string | null;
  }>(sql`
    with detail as materialized (
      select public.clinic_archived_encounter_with_history(
        ${caseId}::uuid,${owner ?? null}::uuid,${entry.kind},${entry.reference}
      ) encounter
    ), timeline as materialized (
      select public.clinic_imported_history_with_access(${caseId}::uuid,${owner ?? null}::uuid) history
    )
    select detail.encounter,timeline.history,
      case when ${entry.kind}='control' then
        public.clinic_control_filing_offer(${caseId}::uuid,${owner ?? null}::uuid,${entry.reference})
      end "filingOffer"
    from detail cross join timeline
    where detail.encounter->'snapshotAt'=timeline.history->'snapshotAt'
      and timeline.history->'canOpenDetail'='true'::jsonb
  `);
  return row
    ? {
        encounter: archivedEncounter.parse(row.encounter),
        history: importedHistory.parse(row.history),
        filingOffer: row.filingOffer,
      }
    : null;
}
