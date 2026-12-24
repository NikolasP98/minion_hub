import { expect, it } from 'vitest';
import {
  businessTableQueryText,
  getBusinessKnowledgeDomain,
  normalizeBusinessKnowledgeRecord,
} from './brain-business-corpus.service';

it('exports exact as-posted carrying text without changing legacy bin rate and quantity fields', () => {
  const domain = getBusinessKnowledgeDomain('stock');
  const table = domain.tables.find((definition) => definition.table === 'stk_bins');
  if (!table) throw new Error('Missing stock bin corpus contract');
  expect(businessTableQueryText(table)).toContain(
    "to_jsonb(r) || jsonb_build_object('as_posted_value',r.as_posted_value::text)",
  );

  // Mimic a Postgres driver's JSON decode. PostgreSQL's encoder itself still
  // needs native qualification against the real report view.
  const amount = '9007199254740993.123456789012345678901234567890123456789';
  const doc = normalizeBusinessKnowledgeRecord(domain, {
    externalId: 'synthetic',
    recordType: 'stk_bins',
    title: 'Synthetic bin',
    payload: JSON.parse('{"as_posted_value":"' + amount + '","qty":2,"valuation_rate":10}'),
    occurredAt: null,
    sourceUpdatedAt: null,
  });
  expect(JSON.parse(doc.rawText)).toEqual({ as_posted_value: amount, qty: 2, valuation_rate: 10 });
  expect(doc.normalizedText).toContain('As Posted Value: ' + amount);
  expect(doc.chunks.some((c) => c.chunkText.includes(amount))).toBe(true);
  expect(String(JSON.parse('{"legacy":' + amount + '}').legacy)).not.toBe(amount);
});
