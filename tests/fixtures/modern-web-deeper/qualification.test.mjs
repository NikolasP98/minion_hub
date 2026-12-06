import { test } from 'node:test';
import assert from 'node:assert/strict';
import { qualify, requiredEngines, requiredScenarios } from './qualification.mjs';
const complete = () => ({
  engines: requiredEngines,
  filtered: false,
  results: requiredEngines.flatMap((engine) =>
    requiredScenarios.map((name) => ({ engine, name, pass: true })),
  ),
  unavailable: [],
  errors: [],
});
test('requires complete114-pair product', () => {
  assert.equal(complete().results.length, 114);
  assert.equal(qualify(complete()).qualified, true);
});
for (const [name, change] of Object.entries({
  missingCase: (r) => r.results.pop(),
  missingEngine: (r) => {
    r.engines = ['chromium', 'firefox'];
    r.results = r.results.filter((s) => s.engine !== 'webkit');
  },
  duplicate: (r) => r.results.push(r.results[0]),
  unexpected: (r) => r.results.push({ engine: 'chromium', name: 'unknown', pass: true }),
  failed: (r) => (r.results[0].pass = false),
  unavailable: (r) => r.unavailable.push('webkit'),
  error: (r) => r.errors.push('runtime'),
  filtered: (r) => (r.filtered = true),
}))
  test('rejects ' + name, () => {
    const r = complete();
    change(r);
    assert.equal(qualify(r).qualified, false);
  });
