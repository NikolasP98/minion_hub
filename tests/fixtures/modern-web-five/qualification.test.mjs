import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualify, requiredEngines, requiredScenarios } from './qualification.mjs';

function complete() {
  return {
    engines: [...requiredEngines],
    filtered: false,
    results: requiredEngines.flatMap((engine) =>
      requiredScenarios.map((name) => ({ engine, name, pass: true })),
    ),
    unavailable: [],
    errors: [],
  };
}

test('all 87 unique passing cases qualify regardless of engine order', () => {
  const run = complete();
  run.engines.reverse();
  const result = qualify(run);
  assert.equal(result.expected, 87);
  assert.equal(result.executed, 87);
  assert.equal(result.qualified, true);
  assert.equal(result.status, 'qualified');
});

test('missing browsers cannot qualify despite every executed case passing', () => {
  const run = complete();
  run.results = run.results.filter(({ engine }) => engine === 'chromium');
  run.unavailable = [{ engine: 'firefox' }, { engine: 'webkit' }];
  const result = qualify(run);
  assert.equal(result.qualified, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.missing.length, 58);
});

test('any unavailable entry or page error prevents qualification', () => {
  for (const field of ['unavailable', 'errors']) {
    const run = complete();
    run[field].push({ engine: 'chromium', error: 'failure' });
    assert.equal(qualify(run).qualified, false);
  }
});

test('filtered runs remain diagnostic even when the filter matches everything', () => {
  const run = complete();
  run.filtered = true;
  assert.equal(qualify(run).qualified, false);
  assert.equal(qualify(run).status, 'diagnostic');
});

test('subset, duplicate and unknown engine selections are diagnostic', () => {
  for (const engines of [
    ['chromium'],
    ['chromium', 'chromium', 'webkit'],
    [...requiredEngines, 'chromium'],
    ['chromium', 'firefox', 'unknown'],
    [],
  ]) {
    const result = qualify({ ...complete(), engines });
    assert.equal(result.qualified, false);
    assert.equal(result.status, 'diagnostic');
  }
});

test('a missing case fails even when a duplicate preserves the total count', () => {
  const run = complete();
  run.results[0] = run.results[1];
  const result = qualify(run);
  assert.equal(result.executed, 87);
  assert.equal(result.qualified, false);
  assert.equal(result.missing.length, 1);
  assert.equal(result.duplicates.length, 1);
});

test('unexpected, extra, empty and failed results cannot qualify', () => {
  const mutations = [
    (run) => {
      run.results[0] = { engine: 'chromium', name: 'unknown', pass: true };
    },
    (run) => {
      run.results.push(run.results[0]);
    },
    (run) => {
      run.results = [];
    },
    (run) => {
      run.results[0].pass = false;
    },
  ];
  for (const mutate of mutations) {
    const run = complete();
    mutate(run);
    assert.equal(qualify(run).qualified, false);
  }
});
