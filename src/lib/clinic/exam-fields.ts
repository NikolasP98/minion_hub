export const vitalFields = [
  'systolic',
  'diastolic',
  'heart_rate',
  'respiratory_rate',
  'temperature',
  'weight',
  'height',
  'abdominal',
  'neck',
  'upper_abdominal',
  'middle_abdominal',
  'lower_abdominal',
  'limb',
  'glans',
] as const;

export const laboratoryFields = [
  'fasting_glucose',
  'basal_insulin',
  'homa_ir',
  'creatinine',
  'cholesterol',
  'triglycerides',
  'hdl',
  'ldl',
  'tsh',
  't3',
  'free_t4',
  'hemoglobin',
  'vitamin_b12',
  'prolactin',
  'ferritin',
  'vitamin_d',
] as const;

export const examFields = [...vitalFields, ...laboratoryFields] as const;
export type ExamField = (typeof examFields)[number];
export type Exam = Partial<Record<ExamField, string>>;
