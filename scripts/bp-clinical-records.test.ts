import { describe, expect, it } from 'vitest';
import {
  buildRecords,
  contactIdFor,
  documentOf,
  fileIdFor,
  headerTemplate,
  renderRecordHtml,
} from './bp-clinical-records';
import { fixture } from './bp-clinical-records.fixture';
import { uuid5 } from './bp-import';

describe('bp clinical records', () => {
  it('places every clinical row in a patient record, or names it with a reason', () => {
    const src = fixture();
    const built = buildRecords(src);
    expect(built.records.map((r) => r.paciente.id_paciente)).toEqual([1, 2]); // no clinical rows ⇒ no file
    expect(built.placed).toMatchObject({
      consulta_clinica: 2,
      antecedente_clinico: 1,
      antecedente_alergia: 1,
      examen_fisico: 1,
      diagnostico: 1,
      consulta_correccion: 1,
      control_clinico: 2,
      control_reprogramacion: 1,
      'cosmiatria_local.control_seguimiento': 1,
      plan_trabajo: 2,
      plan_tratamiento: 2,
      tratamiento_realizado: 2,
      consulta_borrador: 1,
    });
    expect(built.skipped.map((s) => [s.table, s.id])).toEqual([
      ['consulta_borrador', 'b2'], // identity only
      ['consulta_borrador', 'b3'], // not a registered patient
      ['consulta_borrador', 'b4'], // no identity
      ['tratamiento_realizado', '3'], // linked to nothing
    ]);
    expect(built.records[1].drafts.map((d) => d.id_borrador)).toEqual(['b1']);
  });

  it('renders the archive sheet sections and escapes the data', () => {
    const src = fixture();
    src.consultas[0].motivo_consulta = 'Motivo <b>sintético</b>';
    const rec = buildRecords(src).records[0];
    const html = renderRecordHtml(rec, src, { snapshot: '2026-12-18' });
    for (const s of [
      'Historia clínica',
      'N.º de consulta 0000100',
      'Antecedentes clínicos',
      'Alergias',
      'Retirados en esta consulta',
      'Presión arterial (mmHg)',
      'Perfil lipídico',
      'CIE-10 Z00.0',
      'Plan y procedimientos',
      'Observación del ítem',
      'Corrección N.º 1',
      'Después sintético',
      'Control N.º 5',
      'Tratamiento en seguimiento',
      'Motivo de no aceptación: Precio',
      'Control N.º 6',
      'Reprogramación',
      'CMP 99999',
    ])
      expect(html).toContain(s);
    expect(html).toContain('Motivo &lt;b&gt;sintético&lt;/b&gt;');
    expect(html).not.toContain('<b>sintético</b>');
  });

  it('puts the patient and the archive notice in every page header', () => {
    const p = fixture().pacientes[1];
    const h = headerTemplate(p, '2026-12-18');
    expect(h).toContain('Beto Prueba Dos');
    expect(h).toContain('CE 00000002');
    expect(h).toContain(
      'Copia de archivo exportada de la app clínica BP, 18/12/2026. El registro oficial sigue en la app clínica.',
    );
    expect(documentOf({})).toBe('Documento no consignado');
  });

  it('gives one stable file per patient per snapshot, on the phase A contact', () => {
    expect(fileIdFor(1, '2026-12-18')).toBe(fileIdFor(1, '2026-12-18'));
    expect(fileIdFor(1, '2026-12-18')).not.toBe(fileIdFor(1, '2027-01-10'));
    expect(fileIdFor(1, '2026-12-18')).not.toBe(fileIdFor(2, '2026-12-18'));
    expect(contactIdFor(1)).toBe(uuid5('contact:paciente:1'));
  });
});
