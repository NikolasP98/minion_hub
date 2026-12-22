/**
 * Bellezas Peruanas clinical records (Kip item 206, phase B). The hub has no
 * clinical module, so each patient's clinical history from their app travels
 * as ONE PDF ("copia de archivo"), laid out like their app's "Imprimir para
 * archivo" sheet, attached to the patient's CRM contact through the hub's own
 * attachment tables (files + attachment_file_state + attachment_links + the
 * same `attachment.link` audit row) and the hub's blob driver, under
 * `<org>/attachments/<file id>/<file name>`.
 *
 *   bun scripts/bp-clinical-records.ts --source <url of a restored BP dump> --assets <their codigo_interfaz dir> \
 *     --out <dir for the PDFs> --actor <profile uuid> --snapshot 2026-12-18 [--apply]
 *
 * Target DB: SUPABASE_DB_URL. Blob storage: the B2_* / STORAGE_* env the hub uses.
 * One file per patient per snapshot: the file id is a UUIDv5 of (org, patient,
 * snapshot date), so a second run with the same snapshot uploads nothing. A
 * later snapshot (cutover) adds a new, dated copy next to the old one.
 *
 * Health data (Ley 29733): the script prints counts and ids only, never a
 * name, document number or clinical text. The PDFs land in --out; delete
 * them after the apply.
 */
import postgres from 'postgres';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ORG, uuid5 } from './bp-import';
import { s3Driver, resolveS3Config } from '../src/server/storage/drivers/s3';
import { validateAttachment, ATTACHMENT_LIMITS } from '../src/lib/attachments/limits';

const ORG_SLUG = 'bellezas-peruanas';
/** ATTACHMENT_OBJECT_MODULE.crm_contact (src/server/services/attachment-access.ts). */
const CRM_MODULE = 'crm';
const AUDIT_ACTOR_NAME = (snapshot: string) =>
  `Importación app clínica BP (copia ${esDate(snapshot)})`;

type R = Record<string, unknown>;

export interface ClinicalSrc {
  pacientes: R[];
  medicos: R[];
  usuarios: R[];
  tratamientos: R[];
  consultas: R[];
  antecedentes: R[];
  alergias: R[];
  alimentarios: R[];
  hospitalizaciones: R[];
  sustancias: R[];
  examenes: R[];
  diagnosticos: R[];
  correcciones: R[];
  controles: R[];
  reprogramaciones: R[];
  seguimientos: R[];
  planes: R[];
  planItems: R[];
  closers: R[];
  closerItems: R[];
  realizaciones: R[];
  borradores: R[];
}

/** Source tables this script places in the PDFs, by ClinicalSrc key. */
export const CLINICAL_TABLES: Record<
  Exclude<keyof ClinicalSrc, 'pacientes' | 'medicos' | 'usuarios' | 'tratamientos'>,
  string
> = {
  consultas: 'consulta_clinica',
  antecedentes: 'antecedente_clinico',
  alergias: 'antecedente_alergia',
  alimentarios: 'antecedente_alimentario',
  hospitalizaciones: 'antecedente_hospitalizacion',
  sustancias: 'antecedente_sustancia',
  examenes: 'examen_fisico',
  diagnosticos: 'diagnostico',
  correcciones: 'consulta_correccion',
  controles: 'control_clinico',
  reprogramaciones: 'control_reprogramacion',
  seguimientos: 'cosmiatria_local.control_seguimiento',
  planes: 'plan_trabajo',
  planItems: 'plan_tratamiento',
  closers: 'plan_closer',
  closerItems: 'plan_tratamiento_servicio_producto_closer',
  realizaciones: 'tratamiento_realizado',
  borradores: 'consulta_borrador',
};

export interface Visit {
  consulta: R;
  antecedente: R | null;
  examen: R | null;
  diagnosticos: R[];
  correcciones: R[];
  plan: { planes: R[]; items: R[]; closers: R[]; closerItems: R[]; realizadas: R[] };
  controles: Array<{
    control: R;
    examen: R | null;
    reprogramaciones: R[];
    seguimiento: R[];
    plan: { planes: R[]; items: R[]; closers: R[]; closerItems: R[]; realizadas: R[] };
  }>;
}

export interface PatientRecord {
  paciente: R;
  visits: Visit[];
  drafts: R[];
}

export interface Built {
  records: PatientRecord[];
  /** Rows placed in a PDF, per source table. */
  placed: Record<string, number>;
  /** Rows not placed, with the reason (ids only). */
  skipped: Array<{ table: string; id: string; reason: string }>;
}

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

const txt = (v: unknown): string =>
  v == null ? '' : typeof v === 'boolean' ? (v ? 'Sí' : 'No') : String(v).trim();
const num = (v: unknown): number | null => (v == null || v === '' ? null : Number(v));
const by = <T extends R>(rows: T[], key: string) => {
  const m = new Map<number, T[]>();
  for (const r of rows) {
    const k = num(r[key]);
    if (k == null) continue;
    (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  }
  return m;
};
const plain = (s: unknown) => txt(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

/** What a draft holds beyond the patient's identity (labels → values). */
export function draftContent(
  contenido: R,
  tratamientoName: (id: number) => string,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  const c = (contenido.consulta_clinica ?? {}) as R;
  if (txt(c.motivo_consulta)) out.push(['Motivo', txt(c.motivo_consulta)]);
  for (const d of (Array.isArray(contenido.diagnostico) ? contenido.diagnostico : []) as R[]) {
    const v = join2([
      d.descripcion,
      d.codigo_cie10 ? `CIE-10 ${txt(d.codigo_cie10)}` : '',
      d.tipo_diagnostico,
      d.observacion,
    ]);
    if (txt(d.descripcion) || txt(d.codigo_cie10)) out.push(['Diagnóstico', v]);
  }
  for (const p of (Array.isArray(contenido.plan_tratamiento)
    ? contenido.plan_tratamiento
    : []) as R[]) {
    const name = num(p.id_tratamiento) != null ? tratamientoName(num(p.id_tratamiento)!) : '';
    const v = join2([name, p.estado, p.observacion]);
    if (v) out.push(['Recomendación', v]);
  }
  const w = (contenido.plan_trabajo ?? {}) as R;
  if (txt(w.observaciones)) out.push(['Indicaciones del plan', txt(w.observaciones)]);
  for (const r of (Array.isArray(contenido.tratamiento_realizado)
    ? contenido.tratamiento_realizado
    : []) as R[]) {
    const v = join2([r.numero_sesion ? `Sesión ${txt(r.numero_sesion)}` : '', r.observacion]);
    if (v) out.push(['Realizado', v]);
  }
  const e = contenido.examen_fisico;
  if (e && typeof e === 'object')
    for (const [k, v] of Object.entries(e as R))
      if (txt(v) && MEDICIONES[k]) out.push([MEDICIONES[k][0], txt(v)]);
  const a = contenido.antecedente_clinico;
  if (a && typeof a === 'object')
    for (const [k, v] of Object.entries(a as R))
      if (txt(v) && ESCALARES[k]) out.push([ESCALARES[k], txt(v)]);
  for (const [key, [label, describe]] of Object.entries(LISTAS)) {
    const list = contenido[`antecedente_${key}`];
    for (const r of (Array.isArray(list) ? list : []) as R[])
      if (describe(r)) out.push([label, describe(r)]);
  }
  return out;
}

export function buildRecords(src: ClinicalSrc): Built {
  const placed: Record<string, number> = {};
  const skipped: Built['skipped'] = [];
  const place = (table: string, n = 1) => (placed[table] = (placed[table] ?? 0) + n);
  const tratamientoName = (id: number) =>
    txt(src.tratamientos.find((t) => num(t.id_tratamiento) === id)?.nombre);

  const antecedenteOf = new Map(src.antecedentes.map((a) => [num(a.id_consulta)!, a]));
  // Keyed like LISTAS; the table is `antecedente_<key>`.
  const lists = {
    alergia: by(src.alergias, 'id_antecedente'),
    alimentario: by(src.alimentarios, 'id_antecedente'),
    hospitalizacion: by(src.hospitalizaciones, 'id_antecedente'),
    sustancia: by(src.sustancias, 'id_antecedente'),
  };
  const examByConsulta = by(
    src.examenes.filter((e) => num(e.id_control) == null),
    'id_consulta',
  );
  const examByControl = by(
    src.examenes.filter((e) => num(e.id_control) != null),
    'id_control',
  );
  const dxBy = by(src.diagnosticos, 'id_consulta');
  const corrBy = by(src.correcciones, 'id_consulta');
  const controlsBy = by(src.controles, 'id_consulta');
  const reproBy = by(src.reprogramaciones, 'id_control');
  const segBy = by(src.seguimientos, 'id_control');
  const itemsBy = by(src.planItems, 'id_plan');
  const closerItemsBy = by(src.closerItems, 'id_plan_closer');

  const planFor = (where: (r: R) => boolean, realizadas: R[]) => {
    const planes = src.planes.filter(where);
    const closers = src.closers.filter(where);
    const items = planes.flatMap((p) => itemsBy.get(num(p.id_plan)!) ?? []);
    const closerItems = closers.flatMap((p) => closerItemsBy.get(num(p.id_plan_closer)!) ?? []);
    place('plan_trabajo', planes.length);
    place('plan_closer', closers.length);
    place('plan_tratamiento', items.length);
    place('plan_tratamiento_servicio_producto_closer', closerItems.length);
    place('tratamiento_realizado', realizadas.length);
    return { planes, items, closers, closerItems, realizadas };
  };

  const records: PatientRecord[] = [];
  for (const paciente of src.pacientes) {
    const pid = num(paciente.id_paciente)!;
    const visits: Visit[] = src.consultas
      .filter((c) => num(c.id_paciente) === pid)
      .sort(
        (a, b) =>
          txt(a.fecha_hora).localeCompare(txt(b.fecha_hora)) ||
          num(a.id_consulta)! - num(b.id_consulta)!,
      )
      .map((consulta) => {
        const id = num(consulta.id_consulta)!;
        place('consulta_clinica');
        const antecedente = antecedenteOf.get(id) ?? null;
        if (antecedente) {
          place('antecedente_clinico');
          for (const [k, m] of Object.entries(lists)) {
            const rows = m.get(num(antecedente.id_antecedente)!) ?? [];
            (antecedente as R)[`_${k}`] = rows;
            place(`antecedente_${k}`, rows.length);
          }
        }
        const examen = examByConsulta.get(id)?.[0] ?? null;
        place('examen_fisico', examByConsulta.get(id)?.length ?? 0);
        const diagnosticos = dxBy.get(id) ?? [];
        place('diagnostico', diagnosticos.length);
        const correcciones = corrBy.get(id) ?? [];
        place('consulta_correccion', correcciones.length);
        const plan = planFor(
          (r) => num(r.id_consulta) === id && num(r.id_control) == null,
          src.realizaciones.filter((r) => num(r.id_consulta_realizacion) === id),
        );
        const controles = (controlsBy.get(id) ?? [])
          .sort(
            (a, b) =>
              txt(a.fecha_realizacion ?? a.fecha_programada).localeCompare(
                txt(b.fecha_realizacion ?? b.fecha_programada),
              ) || num(a.id_control)! - num(b.id_control)!,
          )
          .map((control) => {
            const cid = num(control.id_control)!;
            place('control_clinico');
            const reprogramaciones = reproBy.get(cid) ?? [];
            place('control_reprogramacion', reprogramaciones.length);
            const seguimiento = segBy.get(cid) ?? [];
            place('cosmiatria_local.control_seguimiento', seguimiento.length);
            place('examen_fisico', examByControl.get(cid)?.length ?? 0);
            return {
              control,
              examen: examByControl.get(cid)?.[0] ?? null,
              reprogramaciones,
              seguimiento,
              plan: planFor(
                (r) => num(r.id_control) === cid,
                src.realizaciones.filter((r) => num(r.id_control_realizacion) === cid),
              ),
            };
          });
        return { consulta, antecedente, examen, diagnosticos, correcciones, plan, controles };
      });
    records.push({ paciente, visits, drafts: [] });
  }

  // Drafts carry no patient id: match on the document number and the full name.
  for (const b of src.borradores) {
    const c = (b.contenido ?? {}) as R;
    const p = (c.paciente ?? {}) as R;
    const id = txt(b.id_borrador);
    const rec = records.find(
      (r) =>
        txt(p.numero_documento) !== '' &&
        txt(r.paciente.numero_documento) === txt(p.numero_documento) &&
        plain(r.paciente.nombres) === plain(p.nombres) &&
        plain(r.paciente.apellidos) === plain(p.apellidos),
    );
    if (!rec) {
      skipped.push({
        table: 'consulta_borrador',
        id,
        reason: txt(p.numero_documento)
          ? 'unsaved draft for a person who is not registered as a patient in their app'
          : 'unsaved draft with no patient identity',
      });
      continue;
    }
    if (!draftContent(c, tratamientoName).length) {
      skipped.push({
        table: 'consulta_borrador',
        id,
        reason: "unsaved draft holding only the patient's identity, which the record already has",
      });
      continue;
    }
    rec.drafts.push(b);
    place('consulta_borrador');
  }

  // Everything clinical must be placed or named.
  const placedIds = new Set<string>();
  for (const rec of records)
    for (const v of rec.visits) {
      for (const r of v.plan.realizadas) placedIds.add(`tr:${txt(r.id_realizacion)}`);
      for (const c of v.controles)
        for (const r of c.plan.realizadas) placedIds.add(`tr:${txt(r.id_realizacion)}`);
    }
  for (const r of src.realizaciones)
    if (!placedIds.has(`tr:${txt(r.id_realizacion)}`))
      skipped.push({
        table: 'tratamiento_realizado',
        id: txt(r.id_realizacion),
        reason: 'session linked to no consultation or control',
      });

  return { records: records.filter((r) => r.visits.length || r.drafts.length), placed, skipped };
}

/** One file per patient per snapshot. */
export const fileIdFor = (idPaciente: number, snapshot: string) =>
  uuid5(`clinical_record:paciente:${idPaciente}:${snapshot}`);
export const fileNameFor = (snapshot: string) => `Historia clínica - copia app BP ${snapshot}.pdf`;
export const contactIdFor = (idPaciente: number) => uuid5(`contact:paciente:${idPaciente}`);

// ---------------------------------------------------------------------------
// Rendering (their archivo_clinico layout: A4, brand header, label/value rows)
// ---------------------------------------------------------------------------

const MEDICIONES: Record<string, [string, string]> = {
  presion_sistolica: ['Presión sistólica', 'mmHg'],
  presion_diastolica: ['Presión diastólica', 'mmHg'],
  frecuencia_cardiaca: ['Frecuencia cardíaca', 'latidos/min'],
  frecuencia_respiratoria: ['Frecuencia respiratoria', 'resp/min'],
  temperatura: ['Temperatura', '°C'],
  peso: ['Peso', 'kg'],
  talla: ['Talla', 'm'],
  perimetro_abdominal_alto: ['Perímetro abdominal alto', 'cm'],
  perimetro_abdominal_medio: ['Perímetro abdominal medio', 'cm'],
  perimetro_abdominal_bajo: ['Perímetro abdominal bajo', 'cm'],
  circunferencia_miembro: ['Circunferencia del miembro', 'cm'],
  medida_glande: ['Medida de glande', 'cm'],
  glucosa_ayunas: ['Glucosa en ayunas', ''],
  insulina_basal: ['Insulina basal', ''],
  homa_ir: ['HOMA-IR', ''],
  creatinina: ['Creatinina', ''],
  colesterol: ['Colesterol', ''],
  trigliceridos: ['Triglicéridos', ''],
  hdl: ['HDL', ''],
  ldl: ['LDL', ''],
  tsh: ['TSH', ''],
  t3: ['T3', ''],
  t4_libre: ['T4 libre', ''],
  hemoglobina: ['Hemoglobina', ''],
  vitamina_b12: ['Vitamina B12', ''],
  prolactina: ['Prolactina', ''],
  ferritina: ['Ferritina', ''],
  vitamina_d: ['Vitamina D', ''],
  perimetro_abdominal: ['Perímetro abdominal (registro anterior)', 'cm'],
  circuenferencia_cuello: ['Circunferencia de cuello (registro anterior)', 'cm'],
  examen_preferencial: ['Examen preferencial', ''],
};
const EXAM_GROUPS: Array<[string, string[]]> = [
  [
    'Signos vitales',
    [
      'presion_sistolica',
      'presion_diastolica',
      'frecuencia_cardiaca',
      'frecuencia_respiratoria',
      'temperatura',
    ],
  ],
  [
    'Medidas corporales',
    [
      'peso',
      'talla',
      'perimetro_abdominal_alto',
      'perimetro_abdominal_medio',
      'perimetro_abdominal_bajo',
      'perimetro_abdominal',
      'circuenferencia_cuello',
    ],
  ],
  ['Medidas de miembro', ['circunferencia_miembro', 'medida_glande']],
  [
    'Exámenes de laboratorio',
    [
      'glucosa_ayunas',
      'insulina_basal',
      'homa_ir',
      'creatinina',
      'tsh',
      't3',
      't4_libre',
      'hemoglobina',
      'vitamina_b12',
      'prolactina',
      'ferritina',
      'vitamina_d',
    ],
  ],
  ['Exámenes de laboratorio · Perfil lipídico', ['colesterol', 'trigliceridos', 'hdl', 'ldl']],
  ['Examen preferencial', ['examen_preferencial']],
];
const ESCALARES: Record<string, string> = {
  alcohol: 'Alcohol',
  tabaco: 'Tabaco',
  actividad_fisica: 'Actividad física',
  consumo_agua: 'Agua (L/día)',
  horas_sueno: 'Sueño (h)',
  antecedentes_patologicos: 'Patológicos',
  antecedentes_quirurgicos: 'Quirúrgicos',
  medicacion_actual: 'Medicación actual',
};
const join2 = (vals: unknown[], sep = ' · ') => vals.map(txt).filter(Boolean).join(sep);
const LISTAS: Record<string, [string, (r: R) => string]> = {
  alergia: ['Alergias', (r) => join2([r.sustancia, r.reaccion, r.gravedad, r.observacion])],
  sustancia: [
    'Consumo de sustancias',
    (r) => join2([r.tipo_sustancia, r.nombre_sustancia, r.frecuencia, r.cantidad, r.observacion]),
  ],
  alimentario: ['Alimentación', (r) => join2([r.tipo_habito, r.frecuencia, r.observacion])],
  hospitalizacion: [
    'Hospitalizaciones',
    (r) => join2([r.motivo, r.centro, esDate(r.fecha_inicio), esDate(r.fecha_fin), r.observacion]),
  ],
};

const LIMA = 'America/Lima';
export function esDate(v: unknown): string {
  const raw = txt(v);
  if (!raw) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.split('-').reverse().join('/');
  const d = new Date(raw);
  return Number.isFinite(d.getTime())
    ? new Intl.DateTimeFormat('es-PE', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        timeZone: LIMA,
      }).format(d)
    : raw;
}
function esDateTime(v: unknown): string {
  const raw = txt(v);
  if (!raw || /^\d{4}-\d{2}-\d{2}$/.test(raw)) return esDate(raw);
  const d = new Date(raw);
  if (!Number.isFinite(d.getTime())) return raw;
  const day = new Intl.DateTimeFormat('es-PE', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: LIMA,
  }).format(d);
  const time = new Intl.DateTimeFormat('es-PE', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: LIMA,
  }).format(d);
  return time === '00:00' ? day : `${day} · ${time}`;
}
const esc = (s: unknown) =>
  txt(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const fullName = (r: R | undefined | null) => join2([r?.nombres, r?.apellidos], ' ');
export const documentOf = (p: R) =>
  txt(p.tipo_documento) && txt(p.numero_documento)
    ? `${txt(p.tipo_documento)} ${txt(p.numero_documento)}`
    : txt(p.tipo_documento) || txt(p.numero_documento) || 'Documento no consignado';
const pad7 = (n: unknown) => txt(n).padStart(7, '0');

export interface RenderOpts {
  snapshot: string;
  logo?: string;
  watermark?: string;
}

/** The page header every page carries (Chromium header template: inline styles only). */
export function headerTemplate(p: R, snapshot: string): string {
  return `<div style="width:100%;margin:0 16mm;font:7.5pt Arial,sans-serif;color:#624e40;display:flex;justify-content:space-between;gap:4mm;border-bottom:.5pt solid #b59274;padding-bottom:1.2mm">
<span><b>${esc(fullName(p))}</b> · ${esc(documentOf(p))}</span>
<span style="text-align:right">Copia de archivo exportada de la app clínica BP, ${esc(esDate(snapshot))}. El registro oficial sigue en la app clínica.</span></div>`;
}
export const FOOTER_TEMPLATE = `<div style="width:100%;margin:0 16mm;font:7pt Arial,sans-serif;color:#8a7768;text-align:right">Página <span class="pageNumber"></span> de <span class="totalPages"></span></div>`;

export function renderRecordHtml(rec: PatientRecord, src: ClinicalSrc, opts: RenderOpts): string {
  const p = rec.paciente;
  const medico = (id: unknown) => src.medicos.find((m) => num(m.id_medico) === num(id));
  const usuario = (id: unknown) => src.usuarios.find((u) => num(u.id_usuario) === num(id));
  const tratamiento = (id: unknown) =>
    txt(src.tratamientos.find((t) => num(t.id_tratamiento) === num(id))?.nombre);
  const prof = (m: R | undefined) =>
    join2([fullName(m), m?.colegiatura ? `CMP ${txt(m.colegiatura)}` : '']);
  const historia = txt(p.codigo_carpeta)
    ? `Historia ${txt(p.codigo_carpeta)}`
    : `Paciente N.º ${txt(p.id_paciente)}`;

  const rows = (list: Array<[string, unknown] | [string, unknown, boolean]>) =>
    list
      .filter(([, v]) => txt(v))
      .map(
        ([k, v, strong]) =>
          `<tr class="dato${strong ? ' modificado' : ''}"><td class="campo">${esc(k)}</td><td class="valor">${esc(v)}</td></tr>`,
      )
      .join('');
  const section = (
    title: string,
    list: Array<[string, unknown] | [string, unknown, boolean]>,
    cls = '',
  ) => {
    const body = rows(list);
    return body
      ? `<tr class="seccion${cls}"><td colspan="2"><h2>${esc(title)}</h2></td></tr>${body}`
      : '';
  };
  const sub = (title: string) =>
    `<tr class="grupo-examen"><td colspan="2"><h3>${esc(title)}</h3></td></tr>`;
  const sheet = (opts2: {
    numero: string;
    fecha: string;
    titulo: string;
    profesional?: R;
    body: string;
  }) => `
<section class="hoja">
  <div class="marca">${opts.logo ? `<img src="${opts.logo}" alt="">` : '<span></span>'}
    <div class="visita"><span class="numeracion">${esc(opts2.numero)}</span>${opts2.numero === historia ? '' : `<strong class="carpeta">${esc(historia)}</strong>`}<span>${esc(opts2.fecha)}</span></div></div>
  <h1>${esc(opts2.titulo)}</h1>
  <div class="personas">
    <div class="persona"><h2>Paciente</h2><p class="nombre">${esc(fullName(p))}</p><p>${esc(documentOf(p))}</p></div>
    ${opts2.profesional ? `<div class="persona"><h2>Profesional</h2><p class="nombre">${esc(fullName(opts2.profesional))}</p><p>${opts2.profesional.colegiatura ? `CMP ${esc(opts2.profesional.colegiatura)}` : ''}</p></div>` : ''}
  </div>
  <table><colgroup><col class="etiqueta"><col></colgroup><tbody>${opts2.body}</tbody></table>
</section>`;

  const exam = (e: R | null, title: string) => {
    if (!e) return '';
    const groups = EXAM_GROUPS.map(([t, fields]) => {
      const list: Array<[string, unknown]> = [];
      if (
        fields.includes('presion_sistolica') &&
        txt(e.presion_sistolica) &&
        txt(e.presion_diastolica)
      ) {
        list.push([
          'Presión arterial (mmHg)',
          `${txt(e.presion_sistolica)}/${txt(e.presion_diastolica)}`,
        ]);
        fields = fields.filter((f) => f !== 'presion_sistolica' && f !== 'presion_diastolica');
      }
      for (const f of fields) {
        const [label, unit] = MEDICIONES[f];
        list.push([unit ? `${label} (${unit})` : label, e[f]]);
      }
      const body = rows(list);
      return body ? sub(t) + body : '';
    }).join('');
    return groups
      ? `<tr class="seccion"><td colspan="2"><h2>${esc(title)}</h2></td></tr>${groups}`
      : '';
  };
  const antecedentes = (a: R | null) => {
    if (!a) return '';
    const list: Array<[string, unknown]> = Object.entries(ESCALARES).map(([k, label]) => [
      label,
      a[k],
    ]);
    for (const [key, [label, describe]] of Object.entries(LISTAS))
      for (const r of (a[`_${key}`] as R[] | undefined) ?? []) list.push([label, describe(r)]);
    const retired = Array.isArray(a.campos_retirados)
      ? (a.campos_retirados as unknown[]).map((k) => ESCALARES[txt(k)] ?? txt(k))
      : [];
    if (retired.length) list.push(['Retirados en esta consulta', retired.join(' · ')]);
    if (!list.some(([, v]) => txt(v))) list.push(['', 'Sin antecedentes registrados']);
    return section('Antecedentes clínicos', list);
  };
  const plan = (pl: Visit['plan'], suffix = '') => {
    const list: Array<[string, unknown]> = [];
    for (const r of [...pl.items, ...pl.closerItems])
      list.push([
        'Recomendación',
        join2([
          tratamiento(r.id_tratamiento),
          r.estado,
          r.fecha_decision ? `Decisión ${esDateTime(r.fecha_decision)}` : '',
          r.motivo_no_aceptacion ? `Motivo de no aceptación: ${txt(r.motivo_no_aceptacion)}` : '',
          r.resultado_evaluacion
            ? `Evaluación: ${txt(r.resultado_evaluacion)} ${esDateTime(r.fecha_evaluacion)}`
            : '',
          r.observacion,
        ]),
      ]);
    for (const r of [...pl.realizadas].sort((a, b) =>
      txt(a.fecha_hora_realizacion).localeCompare(txt(b.fecha_hora_realizacion)),
    )) {
      const item =
        src.planItems.find((i) => num(i.id_plan_tratamiento) === num(r.id_plan_tratamiento)) ??
        src.closerItems.find((i) => num(i.id_item_closer) === num(r.id_item_closer));
      list.push([
        'Realizado',
        join2([
          item
            ? tratamiento(item.id_tratamiento)
            : 'Sesión registrada sin tratamiento ni venta vinculados en la app',
          r.numero_sesion ? `Sesión ${txt(r.numero_sesion)}` : '',
          esDateTime(r.fecha_hora_realizacion),
          fullName(medico(r.id_medico)),
          r.observacion,
        ]),
      ]);
    }
    for (const w of [...pl.planes, ...pl.closers])
      list.push(['Indicaciones del plan', w.observaciones]);
    return section(join2(['Plan y procedimientos', suffix]), list, ' plan-archivo');
  };
  const corrections = (list: R[]) =>
    list
      .map((c) => {
        const changes: Array<[string, unknown, boolean]> = [
          ['Fecha', esDateTime(c.fecha_correccion), false],
          ['Corregido por', prof(medico(c.id_medico_corrector)), false],
          ['Motivo', c.motivo, false],
        ];
        const before = (c.antes ?? {}) as R;
        const after = (c.despues ?? {}) as R;
        for (const k of [...new Set([...Object.keys(before), ...Object.keys(after)])]) {
          if (
            k === 'version_ficha' ||
            k === 'version' ||
            JSON.stringify(before[k]) === JSON.stringify(after[k])
          )
            continue;
          const label = CORRECTION_LABELS[k] ?? k;
          changes.push([`${label} · antes`, describeValue(k, before[k], tratamiento), false]);
          changes.push([`${label} · después`, describeValue(k, after[k], tratamiento), true]);
        }
        return section(`Corrección N.º ${txt(c.id_correccion)}`, changes);
      })
      .join('');

  const identity = sheet({
    numero: historia,
    fecha: `Copia del ${esDate(opts.snapshot)}`,
    titulo: 'Historia clínica',
    body:
      section('Identificación', [
        ['Documento', documentOf(p)],
        ['Fecha de nacimiento', esDate(p.fecha_nacimiento)],
        ['Sexo', p.sexo === 'F' ? 'Femenino' : p.sexo === 'M' ? 'Masculino' : p.sexo],
        ['Fecha de registro', esDateTime(p.fecha_registro)],
        ['Estado', p.estado],
        ['Código de carpeta', p.codigo_carpeta],
        ['Etiqueta física', p.codigo_fisico],
        ['Ubicación física', p.ubicacion_fisica],
      ]) +
      section('Contenido de esta copia', [
        ...rec.visits.flatMap((v): Array<[string, unknown]> => [
          [`Consulta N.º ${pad7(v.consulta.id_consulta)}`, esDateTime(v.consulta.fecha_hora)],
          ...v.controles.map((c): [string, unknown] => [
            `Control N.º ${txt(c.control.id_control)}`,
            join2([
              c.control.estado,
              esDateTime(c.control.fecha_realizacion ?? c.control.fecha_programada),
            ]),
          ]),
        ]),
        ...(rec.drafts.length
          ? [['Borradores sin guardar', `${rec.drafts.length}`] as [string, unknown]]
          : []),
      ]),
  });

  const visits = rec.visits
    .map((v) => {
      const c = v.consulta;
      const numero = `N.º de consulta ${pad7(c.id_consulta)}`;
      const consultaBody =
        section('Consulta', [
          ['Motivo', c.motivo_consulta],
          ['Registrada', esDateTime(c.fecha_creacion)],
        ]) +
        antecedentes(v.antecedente) +
        exam(v.examen, 'Examen físico de esta visita') +
        section(
          'Diagnósticos',
          v.diagnosticos.map((d): [string, unknown] => [
            'Diagnóstico',
            join2([
              d.descripcion,
              d.codigo_cie10 ? `CIE-10 ${txt(d.codigo_cie10)}` : '',
              d.tipo_diagnostico,
              d.observacion,
            ]),
          ]),
        ) +
        plan(v.plan) +
        corrections(v.correcciones) +
        v.controles
          .map((k) => {
            const ctl = k.control;
            const label = `Control N.º ${txt(ctl.id_control)}`;
            return (
              section(label, [
                [
                  'Estado',
                  ctl.estado === 'REALIZADO'
                    ? 'Realizado'
                    : ctl.estado === 'PROGRAMADO'
                      ? 'Programado'
                      : ctl.estado,
                ],
                ['Fecha programada', esDateTime(ctl.fecha_programada)],
                ['Fecha de realización', esDateTime(ctl.fecha_realizacion)],
                ['Profesional', prof(medico(ctl.id_medico))],
                ['Motivo', ctl.motivo_control],
                [
                  'Tratamiento en seguimiento',
                  join2(
                    k.seguimiento.map((s) =>
                      tratamiento(
                        src.planItems.find(
                          (i) => num(i.id_plan_tratamiento) === num(s.id_plan_tratamiento),
                        )?.id_tratamiento,
                      ),
                    ),
                  ),
                ],
                ['Evolución', ctl.evolucion],
                ['Hallazgos', ctl.hallazgos],
                ['Indicaciones', ctl.indicaciones],
                ['Próximo control sugerido', esDate(ctl.proximo_control_sugerido)],
                ...k.reprogramaciones.map((r): [string, unknown] => [
                  'Reprogramación',
                  join2([
                    `${esDateTime(r.fecha_anterior)} → ${esDateTime(r.fecha_nueva)}`,
                    r.motivo,
                    fullName(usuario(r.id_usuario)),
                    `registrada ${esDateTime(r.fecha_cambio)}`,
                  ]),
                ]),
              ]) +
              exam(k.examen, `Examen físico · ${label}`) +
              plan(k.plan, label)
            );
          })
          .join('');
      return sheet({
        numero,
        fecha: esDateTime(c.fecha_hora),
        titulo: 'Consulta clínica',
        profesional: medico(c.id_medico),
        body: consultaBody,
      });
    })
    .join('');

  const drafts = rec.drafts.length
    ? sheet({
        numero: historia,
        fecha: `Copia del ${esDate(opts.snapshot)}`,
        titulo: 'Borradores sin guardar',
        body:
          section('Aviso', [
            [
              '',
              'Formularios de consulta que quedaron sin guardar en la app. No forman parte de la historia guardada y pueden repetir datos que ya figuran arriba.',
            ],
          ]) +
          rec.drafts
            .map((b) =>
              section(`Borrador del ${esDateTime(b.actualizado_en)}`, [
                ['Autor', fullName(usuario(b.id_usuario_propietario))],
                ...draftContent((b.contenido ?? {}) as R, (id) => tratamiento(id)),
              ]),
            )
            .join(''),
      })
    : '';

  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${esc(fileNameFor(opts.snapshot))}</title><style>${CSS}</style></head><body>${opts.watermark ? `<img class="marca-agua" src="${opts.watermark}" alt="">` : ''}${identity}${visits}${drafts}</body></html>`;
}

const CORRECTION_LABELS: Record<string, string> = {
  plan_tratamiento: 'Recomendaciones',
  plan_trabajo: 'Indicaciones del plan',
  diagnostico: 'Diagnósticos',
  motivo_consulta: 'Motivo',
  examen_fisico: 'Examen físico',
  antecedente_clinico: 'Antecedentes',
  tratamiento_realizado: 'Realizado',
};
function describeValue(key: string, v: unknown, tratamiento: (id: unknown) => string): string {
  if (v == null) return '—';
  const one = (r: R): string => {
    if (key === 'diagnostico')
      return join2([
        r.descripcion,
        r.codigo_cie10 ? `CIE-10 ${txt(r.codigo_cie10)}` : '',
        r.tipo_diagnostico,
        r.observacion,
      ]);
    if (key === 'plan_tratamiento')
      return join2([tratamiento(r.id_tratamiento), r.estado, r.observacion]);
    if (key === 'plan_trabajo') return txt(r.observaciones) || '—';
    return join2(
      Object.entries(r)
        .filter(([k]) => !k.startsWith('id_'))
        .map(([, x]) => (typeof x === 'object' ? JSON.stringify(x) : x)),
    );
  };
  if (Array.isArray(v)) return v.length ? (v as R[]).map(one).join('\n') : '—';
  if (typeof v === 'object') return one(v as R) || '—';
  return txt(v) || '—';
}

const CSS = `
@page { size: A4 portrait; margin: 20mm 16mm 14mm; }
body { margin:0; color:#24211f; font:10.5pt/1.35 "Segoe UI","Liberation Sans",Arial,sans-serif; -webkit-print-color-adjust:exact; print-color-adjust:exact; }
* { box-sizing:border-box; overflow-wrap:anywhere; }
.hoja { break-before:page; }
.hoja:first-child { break-before:auto; }
.marca-agua { position:fixed; top:50%; left:50%; transform:translate(-50%,-50%); width:170mm; opacity:1; z-index:-1; }
.marca { display:flex; align-items:center; justify-content:space-between; gap:5mm; padding-bottom:3mm; border-bottom:1pt solid #b59274; }
.marca img { width:30mm; height:30mm; object-fit:contain; }
.visita { display:grid; gap:1mm; text-align:right; font-weight:600; max-width:66%; }
.numeracion { font-size:14pt; }
.carpeta { font-size:12pt; color:#624e40; }
h1 { font:normal 26pt/1.12 Georgia,"Liberation Serif",serif; margin:5mm 0 4mm; }
.personas { display:flex; margin:0 0 5mm; }
.persona { width:55%; padding-right:4mm; }
.persona + .persona { width:45%; border-left:.65pt solid #b59274; padding:0 0 0 6mm; }
.persona h2 { font:600 8pt/1.3 "Segoe UI","Liberation Sans",Arial,sans-serif; text-transform:uppercase; letter-spacing:1pt; margin:0 0 1mm; }
.persona p { margin:1mm 0 0; font-size:9.5pt; }
.persona .nombre { font-size:13pt; font-weight:600; }
table { border-collapse:collapse; table-layout:fixed; width:100%; }
col.etiqueta { width:30%; }
td { vertical-align:top; text-align:left; }
.seccion td { padding:3mm 0 1.4mm; border-top:.6pt solid #b59274; }
.seccion h2 { font:normal 15pt/1.18 Georgia,"Liberation Serif",serif; margin:0; }
.grupo-examen h3 { color:#624e40; font:600 9.5pt/1.3 "Segoe UI","Liberation Sans",Arial,sans-serif; margin:1.5mm 0 .5mm; }
.campo { font-weight:600; padding:1mm 3mm 1mm 0; }
.valor { white-space:pre-line; padding:1mm 0; }
.modificado .campo, .modificado .valor { font-weight:700; }
.plan-archivo td { background:#f5f1eb; }
.plan-archivo .campo, .plan-archivo.seccion td { border-left:2.7pt solid #b59274; padding-left:3.5mm; }
tr.dato { break-inside:avoid; }
.seccion, .grupo-examen { break-after:avoid; }
`;

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

export async function loadClinical(sql: postgres.Sql): Promise<ClinicalSrc> {
  const all = async (from: string, order = '1') =>
    (await sql.unsafe(`select to_jsonb(t) as r from ${from} t order by ${order}`)).map(
      (x) => x.r as R,
    );
  return {
    pacientes: await all(
      `(select p.*, h.codigo_carpeta, h.codigo_fisico, h.ubicacion_fisica from paciente p left join historia_clinica h on h.id_paciente = p.id_paciente)`,
      `(t.id_paciente)`,
    ),
    medicos: await all('medico'),
    usuarios: await all(`(select id_usuario, nombres, apellidos, rol from usuario)`),
    tratamientos: await all(`(select id_tratamiento, nombre from tratamiento)`),
    consultas: await all('consulta_clinica'),
    antecedentes: await all('antecedente_clinico'),
    alergias: await all('antecedente_alergia'),
    alimentarios: await all('antecedente_alimentario'),
    hospitalizaciones: await all('antecedente_hospitalizacion'),
    sustancias: await all('antecedente_sustancia'),
    examenes: await all('examen_fisico'),
    diagnosticos: await all('diagnostico'),
    correcciones: await all('consulta_correccion'),
    controles: await all('control_clinico'),
    reprogramaciones: await all('control_reprogramacion'),
    seguimientos: await all('cosmiatria_local.control_seguimiento'),
    planes: await all('plan_trabajo'),
    planItems: await all('plan_tratamiento'),
    closers: await all('plan_closer'),
    closerItems: await all('plan_tratamiento_servicio_producto_closer'),
    realizaciones: await all('tratamiento_realizado'),
    borradores: await all('consulta_borrador', `(t.actualizado_en)`),
  };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const pageCount = (pdf: Uint8Array) =>
  (
    Buffer.from(pdf)
      .toString('latin1')
      .match(/\/Type\s*\/Page(?![s\w])/g) ?? []
  ).length;

async function main() {
  const apply = process.argv.includes('--apply');
  const [sourceUrl, assets, out, actor, snapshot] = [
    '--source',
    '--assets',
    '--out',
    '--actor',
    '--snapshot',
  ].map(arg);
  const targetUrl = process.env.SUPABASE_DB_URL;
  if (
    !sourceUrl ||
    !assets ||
    !out ||
    !actor ||
    !snapshot ||
    !/^\d{4}-\d{2}-\d{2}$/.test(snapshot) ||
    !targetUrl
  )
    throw new Error(
      'usage: SUPABASE_DB_URL=… bun scripts/bp-clinical-records.ts --source <url> --assets <dir> --out <dir> --actor <profile uuid> --snapshot YYYY-MM-DD [--apply]',
    );
  const dataUri = (file: string) =>
    `data:image/png;base64,${readFileSync(join(assets, file)).toString('base64')}`;
  const render = {
    snapshot,
    logo: dataUri('archivo_logo.png'),
    watermark: dataUri('archivo_marca.png'),
  };

  const src = postgres(sourceUrl, { max: 1, prepare: false });
  const dst = postgres(targetUrl, { max: 1, prepare: false, onnotice: () => {} });
  const { chromium } = await import('playwright');
  const browser = await chromium.launch();
  try {
    const clinical = await loadClinical(src);
    const built = buildRecords(clinical);
    console.log('source table | rows | in a PDF');
    for (const [key, table] of Object.entries(CLINICAL_TABLES)) {
      const rows = clinical[key as keyof ClinicalSrc].length;
      console.log(`${table} | ${rows} | ${built.placed[table] ?? 0}`);
    }
    for (const s of built.skipped) console.log(`skipped ${s.table} ${s.id}: ${s.reason}`);
    for (const [key, table] of Object.entries(CLINICAL_TABLES)) {
      const rows = clinical[key as keyof ClinicalSrc].length;
      const named =
        (built.placed[table] ?? 0) + built.skipped.filter((s) => s.table === table).length;
      if (named !== rows) throw new Error(`${table}: ${rows} rows, ${named} placed or named`);
    }

    // Render every PDF locally first: the dry run reports patients, pages and files.
    mkdirSync(out, { recursive: true });
    const page = await browser.newPage();
    const files: Array<{
      idPaciente: number;
      fileId: string;
      contactId: string;
      bytes: Uint8Array;
      pages: number;
    }> = [];
    for (const rec of built.records) {
      const idPaciente = Number(rec.paciente.id_paciente);
      await page.setContent(renderRecordHtml(rec, clinical, render), { waitUntil: 'load' });
      const bytes = await page.pdf({
        format: 'A4',
        printBackground: true,
        displayHeaderFooter: true,
        headerTemplate: headerTemplate(rec.paciente, snapshot),
        footerTemplate: FOOTER_TEMPLATE,
        margin: { top: '20mm', right: '16mm', bottom: '14mm', left: '16mm' },
      });
      const fileId = fileIdFor(idPaciente, snapshot);
      writeFileSync(join(out, `${fileId}.pdf`), bytes);
      const check = validateAttachment({
        fileName: fileNameFor(snapshot),
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
      });
      if (!check.ok) throw new Error(`paciente ${idPaciente}: ${check.message}`);
      files.push({
        idPaciente,
        fileId,
        contactId: contactIdFor(idPaciente),
        bytes,
        pages: pageCount(bytes),
      });
    }
    await page.close();

    let committed = false;
    await dst.begin(apply ? 'read write' : 'read only', async (tx) => {
      await tx`select set_config('app.current_org_id', ${ORG}, true)`;
      const [org] = await tx`select slug from organizations where id = ${ORG}`;
      if (org?.slug !== ORG_SLUG) throw new Error(`target org ${ORG} is not ${ORG_SLUG}`);
      const contacts = new Set(
        (
          await tx`select id::text from crm_contacts where org_id = ${ORG} and id = any(${files.map((f) => f.contactId)}::uuid[])`
        ).map((r) => r.id),
      );
      const missing = files.filter((f) => !contacts.has(f.contactId));
      if (missing.length)
        throw new Error(
          `no hub contact for paciente ${missing.map((f) => f.idPaciente).join(', ')} (run scripts/bp-import.ts first)`,
        );
      const present = new Set(
        (
          await tx`select id from files where tenant_id = ${ORG} and id = any(${files.map((f) => f.fileId)})`
        ).map((r) => r.id),
      );
      const todo = files.filter((f) => !present.has(f.fileId));
      const [{ used }] =
        await tx`select coalesce(sum(size_bytes), 0)::bigint as used from files where tenant_id = ${ORG}`;
      const adding = todo.reduce((s, f) => s + f.bytes.byteLength, 0);
      if (Number(used) + adding > ATTACHMENT_LIMITS.orgQuotaBytes)
        throw new Error('org storage quota would be exceeded');
      console.log(
        `# BP clinical records ${apply ? 'APPLY' : 'DRY RUN'} → org ${ORG}, snapshot ${snapshot}`,
      );
      console.log(
        `patients with a record: ${files.length}; pages: ${files.reduce((s, f) => s + f.pages, 0)}; bytes: ${files.reduce((s, f) => s + f.bytes.byteLength, 0)}`,
      );
      for (const f of files)
        console.log(
          `paciente ${f.idPaciente} → contact ${f.contactId} file ${f.fileId}: ${f.pages} pages${present.has(f.fileId) ? ' (already attached)' : ''}`,
        );
      console.log(`files to upload: ${todo.length}`);
      if (!apply || !todo.length) return;

      // Storage first (idempotent PUTs on fixed keys), then the private-bucket check on a real
      // object, then the rows. A failure before COMMIT leaves only unreferenced objects.
      const keyOf = (f: (typeof files)[number]) =>
        `${ORG}/attachments/${f.fileId}/${fileNameFor(snapshot)}`;
      for (const f of todo) await s3Driver.put(keyOf(f), f.bytes, 'application/pdf');
      const cfg = resolveS3Config();
      const anon = await fetch(`${cfg.endpoint}/${cfg.bucket}/${encodeURI(keyOf(todo[0]))}`, {
        method: 'HEAD',
      });
      console.log(`anonymous HEAD on an uploaded record: ${anon.status}`);
      if (anon.status !== 401 && anon.status !== 403) {
        for (const f of todo) await s3Driver.delete(keyOf(f));
        throw new Error(
          `bucket answers anonymous reads (${anon.status}): objects deleted, nothing linked`,
        );
      }
      const [acl] = await tx`select to_regprocedure(
        'clinic_cutover.classify_legacy_clinical_file(text,text,uuid,text,jsonb,text)'
      ) is not null as installed`;
      for (const f of todo) {
        const name = fileNameFor(snapshot);
        const changes = tx.json([
          { field: 'fileId', label: 'Attachment', old: null, new: f.fileId },
        ]);
        await tx`insert into files ${tx({ id: f.fileId, tenant_id: ORG, uploaded_by: actor, b2_file_key: keyOf(f), file_name: name, content_type: 'application/pdf', size_bytes: f.bytes.byteLength, category: 'attachment' })}`;
        await tx`insert into attachment_file_state (file_id, org_id, file_key, access_modules) values (${f.fileId}, ${ORG}, ${keyOf(f)}, ${[CRM_MODULE]})`;
        await tx`insert into attachment_links (org_id, file_id, object_type, object_id, linked_by)
          values (${ORG}, ${f.fileId}, 'crm_contact', ${f.contactId}, null) on conflict do nothing`;
        await tx`insert into doc_audit_log (org_id, ref_type, ref_id, op, changes, actor_id, actor_name)
          values (${ORG}, 'crm_contact', ${f.contactId}, 'attachment.link',
            ${changes}, ${actor}, ${AUDIT_ACTOR_NAME(snapshot)})`;
        if (acl?.installed)
          await tx`select clinic_cutover.classify_legacy_clinical_file(
          ${ORG}, 'crm_contact', ${f.contactId}::uuid, 'attachment.link', ${changes}::jsonb, ${AUDIT_ACTOR_NAME(snapshot)}
        )`;
      }
      const back =
        await tx`select f.id, f.size_bytes::int as size, l.object_id::text as contact, s.access_modules
        from files f join attachment_links l on l.file_id = f.id and l.org_id = ${ORG} and l.object_type = 'crm_contact'
        join attachment_file_state s on s.file_id = f.id and s.org_id = ${ORG}
        where f.tenant_id = ${ORG} and f.id = any(${todo.map((f) => f.fileId)})`;
      if (back.length !== todo.length)
        throw new Error(`read-back ${back.length}/${todo.length}; rolled back`);
      for (const f of todo) {
        const head = await s3Driver.head(keyOf(f));
        if (!head || head.size !== f.bytes.byteLength)
          throw new Error(`object for paciente ${f.idPaciente} missing in storage; rolled back`);
      }
      console.log(`read-back: ${back.length} files linked, objects present`);
      committed = true;
    });
    if (committed) console.log('committed');
  } finally {
    await browser.close();
    await src.end();
    await dst.end();
  }
}

if (import.meta.main) await main();
