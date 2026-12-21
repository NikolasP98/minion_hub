import type { ClinicalSrc } from './bp-clinical-records';

// Synthetic people and clinical text only.
export const fixture = (): ClinicalSrc => ({
  pacientes: [
    {
      id_paciente: 1,
      tipo_documento: 'DNI',
      numero_documento: '00000001',
      nombres: 'Ana',
      apellidos: 'Prueba Uno',
      sexo: 'F',
      fecha_nacimiento: '1990-01-02',
      codigo_carpeta: 'A-001',
    },
    {
      id_paciente: 2,
      tipo_documento: 'CE',
      numero_documento: '00000002',
      nombres: 'Beto',
      apellidos: 'Prueba Dos',
      sexo: 'M',
    },
    {
      id_paciente: 3,
      tipo_documento: 'DNI',
      numero_documento: '00000003',
      nombres: 'Sin',
      apellidos: 'Consultas',
    },
  ],
  medicos: [{ id_medico: 7, nombres: 'Dra', apellidos: 'Ficticia', colegiatura: '99999' }],
  usuarios: [{ id_usuario: 9, nombres: 'Recepción', apellidos: 'Demo' }],
  tratamientos: [
    { id_tratamiento: 40, nombre: 'Tratamiento X' },
    { id_tratamiento: 41, nombre: 'Tratamiento Y' },
  ],
  consultas: [
    {
      id_consulta: 100,
      id_paciente: 1,
      id_medico: 7,
      fecha_hora: '2026-11-01T15:00:00+00:00',
      motivo_consulta: 'Motivo sintético',
    },
    {
      id_consulta: 101,
      id_paciente: 2,
      id_medico: 7,
      fecha_hora: '2026-11-02T15:00:00+00:00',
      motivo_consulta: 'Otro motivo',
    },
  ],
  antecedentes: [
    {
      id_antecedente: 500,
      id_consulta: 100,
      alcohol: 'No',
      consumo_agua: 2,
      campos_retirados: ['tabaco'],
    },
  ],
  alergias: [{ id_alergia: 1, id_antecedente: 500, sustancia: 'Sustancia Z', reaccion: 'Leve' }],
  alimentarios: [],
  hospitalizaciones: [],
  sustancias: [],
  examenes: [
    {
      id_examen: 1,
      id_consulta: 100,
      id_control: null,
      presion_sistolica: 120,
      presion_diastolica: 80,
      peso: 60,
      hdl: '50',
    },
  ],
  diagnosticos: [
    {
      id_diagnostico: 1,
      id_consulta: 100,
      codigo_cie10: 'Z00.0',
      descripcion: 'Diagnóstico sintético',
      tipo_diagnostico: 'DEFINITIVO',
    },
  ],
  correcciones: [
    {
      id_correccion: 1,
      id_consulta: 100,
      id_medico_corrector: 7,
      motivo: 'Motivo de corrección sintético',
      antes: { diagnostico: [{ descripcion: 'Antes sintético' }], version_ficha: 1 },
      despues: { diagnostico: [{ descripcion: 'Después sintético' }], version_ficha: 2 },
    },
  ],
  controles: [
    {
      id_control: 5,
      id_consulta: 100,
      id_medico: 7,
      estado: 'REALIZADO',
      fecha_realizacion: '2026-11-10T15:00:00+00:00',
      evolucion: 'Evolución sintética',
    },
    {
      id_control: 6,
      id_consulta: 100,
      estado: 'PROGRAMADO',
      fecha_programada: '2026-12-30T15:00:00+00:00',
    },
  ],
  reprogramaciones: [
    {
      id_reprogramacion: 1,
      id_control: 6,
      fecha_anterior: '2026-12-20T15:00:00+00:00',
      fecha_nueva: '2026-12-30T15:00:00+00:00',
      motivo: 'Cambio',
      id_usuario: 9,
    },
  ],
  seguimientos: [{ id_control: 5, id_plan_tratamiento: 900 }],
  planes: [
    { id_plan: 800, id_consulta: 100, id_control: null, observaciones: 'Indicaciones sintéticas' },
    { id_plan: 801, id_consulta: null, id_control: 5, observaciones: 'Plan del control' },
  ],
  planItems: [
    {
      id_plan_tratamiento: 900,
      id_plan: 800,
      id_tratamiento: 40,
      estado: 'ACEPTADO',
      observacion: 'Observación del ítem',
    },
    {
      id_plan_tratamiento: 901,
      id_plan: 801,
      id_tratamiento: 41,
      estado: 'NO_ACEPTADO',
      motivo_no_aceptacion: 'Precio',
    },
  ],
  closers: [],
  closerItems: [],
  realizaciones: [
    {
      id_realizacion: 1,
      id_plan_tratamiento: 900,
      id_consulta_realizacion: 100,
      id_medico: 7,
      numero_sesion: 1,
      fecha_hora_realizacion: '2026-11-01T16:00:00+00:00',
    },
    {
      id_realizacion: 2,
      id_consulta_realizacion: 101,
      fecha_hora_realizacion: '2026-11-02T16:00:00+00:00',
    },
    { id_realizacion: 3 },
  ],
  borradores: [
    {
      id_borrador: 'b1',
      actualizado_en: '2026-12-01T15:00:00+00:00',
      id_usuario_propietario: 9,
      contenido: {
        paciente: { numero_documento: '00000002', nombres: 'Beto', apellidos: 'Prueba Dos' },
        consulta_clinica: { motivo_consulta: 'Motivo sin guardar' },
        diagnostico: [{}],
      },
    },
    {
      id_borrador: 'b2',
      contenido: {
        paciente: { numero_documento: '00000001', nombres: 'Ana', apellidos: 'Prueba Uno' },
        consulta_clinica: { motivo_consulta: '' },
        diagnostico: [{}],
      },
    },
    {
      id_borrador: 'b3',
      contenido: {
        paciente: { numero_documento: '12345678', nombres: 'No', apellidos: 'Registrada' },
        consulta_clinica: { motivo_consulta: 'x' },
      },
    },
    { id_borrador: 'b4', contenido: { paciente: {}, consulta_clinica: {} } },
  ],
});
