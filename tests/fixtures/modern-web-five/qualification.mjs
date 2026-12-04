export const requiredEngines = ['chromium', 'firefox', 'webkit'];

export const requiredScenarios = [
  ...['320x844', '390x844', '844x390', '1440x1000'].map((size) => `MW-01-${size}`),
  'MW-02-composition',
  ...['overlays', 'sheet'].flatMap((mode) =>
    [
      'normal',
      'static-reduce',
      'live-immediate',
      'live-delay',
      'zero',
      'cancel',
      'closing-reduce',
      'reopen-lock',
    ].map((motion) => `MW-04-${mode}-${motion}`),
  ),
  'MW-04-nested-Escape',
  'MW-03-keyboard-focus',
  'MW-03-nonmodal-pointer-minimize-authority',
  'MW-03-connected-composer-focus',
  ...[320, 390, 1440].map((width) => `MW-05-date-${width}`),
  'MW-05-fine-pointer-density',
];

export function qualify({ engines, filtered, results, unavailable, errors }) {
  const diagnostic =
    filtered ||
    engines.length !== requiredEngines.length ||
    requiredEngines.some((engine) => engines.filter((item) => item === engine).length !== 1);
  const expected = requiredEngines.flatMap((engine) =>
    requiredScenarios.map((name) => ({ engine, name })),
  );
  const key = ({ engine, name }) => JSON.stringify([engine, name]);
  const expectedKeys = new Set(expected.map(key));
  const counts = new Map();
  for (const result of results) counts.set(key(result), (counts.get(key(result)) ?? 0) + 1);
  const missing = expected.filter((scenario) => !counts.has(key(scenario)));
  const duplicates = [...counts].filter(([, count]) => count > 1).map(([pair]) => JSON.parse(pair));
  const unexpected = results.filter((result) => !expectedKeys.has(key(result)));
  const qualified =
    !diagnostic &&
    !unavailable.length &&
    !errors.length &&
    !missing.length &&
    !duplicates.length &&
    !unexpected.length &&
    results.every((result) => result.pass === true);
  return {
    qualified,
    status: diagnostic ? 'diagnostic' : qualified ? 'qualified' : 'failed',
    expected: expected.length,
    executed: results.length,
    missing,
    duplicates,
    unexpected,
  };
}
