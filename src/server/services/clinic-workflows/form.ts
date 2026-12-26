import { reject } from './clinical';
import { examFields } from '$lib/clinic/exam-fields';
import { repeatedGroups } from '$lib/clinic/repeated-records';

/** Today's clinic forms enter local time in Lima. Documentary dates are kept
 * as dates and never filled with midnight when the paper omits the time. */
export function workflowForm(fields: FormData) {
  const value = (key: string) => String(fields.get(key) ?? '').trim();
  const list = (key: string) => fields.getAll(key).map((v) => String(v).trim());
  const when = (key: string) => {
    const raw = value(key);
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)) return `${raw}:00-05:00`;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(raw)) return `${raw}-05:00`;
    return raw;
  };
  const money = (raw: string) => {
    if (!/^\d{1,7}([.,]\d{1,2})?$/.test(raw)) return reject('money');
    const [units, fraction = ''] = raw.replace(',', '.').split('.');
    return Number(units) * 100 + Number(fraction.padEnd(2, '0'));
  };
  const type = value('command');
  const id = value('rowId');
  const at = when('at');
  const reason = value('reason');
  const measures = Object.fromEntries(
    examFields.flatMap((key) => {
      const reading = value('measure_' + key);
      return reading ? [[key, reading]] : [];
    }),
  );
  switch (type) {
    case 'consultation':
    case 'correction': {
      const repeated = Object.fromEntries(
        Object.entries(repeatedGroups).flatMap(([group, columns]) => {
          if (!fields.has(`repeated_${group}`)) return [];
          const values = columns.map((column) => list(`repeated_${group}_${column}`));
          const count = values[0]?.length ?? 0;
          if (count > 30 || values.some((column) => column.length !== count))
            return reject('invalid');
          const rows = Array.from({ length: count }, (_, index) =>
            Object.fromEntries(
              columns.map((column, position) => [column, values[position]?.[index] ?? '']),
            ),
          ).filter((row) => Object.values(row).some(Boolean));
          return [[group, rows]];
        }),
      );
      return {
        type,
        finish: value('finish') === 'true',
        reason,
        note: {
          at,
          reason: value('visitReason'),
          history: value('history'),
          retireHistory: value('retireHistory') === 'on',
          examination: value('examination'),
          measures,
          diagnosis: value('diagnosis'),
          repeated: Object.keys(repeated).length ? repeated : undefined,
          treatmentPlan: value('treatmentPlan'),
        },
      };
    }
    case 'schedule':
      return { type, id, at };
    case 'reschedule':
      return { type, id, at, reason };
    case 'complete':
      return {
        type,
        arrivalId: value('arrivalId') || undefined,
        id,
        at,
        evolution: value('evolution'),
        examination: value('examination'),
        measures,
        treatmentPlan: value('treatmentPlan'),
      };
    case 'disposition':
      return { type, id, reason, status: value('status') };
    case 'procedure': {
      const [saleId, reference] = value('purchase').split('/');
      return { type, id, at: at || 'now', saleId, reference };
    }
    case 'transcribe':
    case 'correct-paper':
      return {
        type,
        correction: reason,
        reference: value('reference'),
        occurredOn: value('occurredOn'),
        occurredAt: when('occurredAt'),
        summary: value('summary'),
        measures,
        stated: money(value('stated')),
        documentType: value('documentType'),
        folderReference: value('folderReference'),
        entries: list('paperKind').map((kind, index) => ({
          kind,
          reference: list('paperReference')[index],
          date: list('paperDate')[index],
          amount: money(list('paperAmount')[index] || '0'),
        })),
        submit: type === 'correct-paper' || value('finish') === 'true',
      };
    case 'reconcile':
      return { type, reason };
    case 'offer':
      return { type, id, product: value('product'), kind: value('kind') };
    case 'decline':
      return { type, id };
    case 'evaluate':
      return { type, id, approved: value('approved') === 'true' };
    case 'sale': {
      const products = list('product');
      const qty = list('qty');
      const quoted = list('quoted');
      const discount = list('discount');
      const discountKey = list('discountKey');
      return {
        type,
        lines: list('line').map((line, index) => ({
          id: line,
          product: products[index],
          qty: Number(qty[index]),
          quoted: money(quoted[index] ?? ''),
          discount: money(discount[index] || '0'),
          discountKey: discountKey[index] ?? '',
        })),
      };
    }
    case 'payment': {
      const parts = list('part');
      const allocations = list('allocation');
      return {
        type,
        id,
        method: value('method'),
        received: money(value('amount')),
        allocations: list('line').flatMap((line, index) =>
          parts[index] ? [{ id: allocations[index], line, amount: money(parts[index]) }] : [],
        ),
      };
    }
    case 'adjust': {
      const amounts = list('adjustmentAmount');
      return {
        type,
        mode: value('mode'),
        confirmed: value('confirmed') === 'on',
        reason,
        method: value('method'),
        allocations: list('adjustmentAllocation').flatMap((allocation, index) =>
          amounts[index] ? [{ allocation, amount: money(amounts[index]) }] : [],
        ),
      };
    }
    case 'void':
      return { type, reason, lines: list('line') };
    case 'follow-up':
      return {
        type,
        id,
        at,
        offer: value('offer'),
        status: value('status'),
        result: value('result'),
        note: value('summary'),
      };
    default:
      return reject('unknown-action');
  }
}
