export const requiredEngines = ['chromium', 'firefox', 'webkit'];

// Spec160 contracts/required-scenarios.json; subsets are never qualified.
export const requiredScenarios = [
  'IME-shared-enter',
  'IME-shared-mod-control',
  'IME-shared-mod-meta-emulated',
  'IME-chat-plain',
  'IME-chat-menu',
  'IME-chat-capture',
  'IME-prompt-idle',
  'IME-prompt-streaming',
  'IME-prompt-parent',
  'IME-contact',
  'IME-native-form',
  'IME-caller-dry-run',
  'IME-caller-hygiene',
  'IME-caller-pinboard-add',
  'IME-caller-pinboard-comment',
  'IME-caller-task-prompt',
  'IME-caller-pipeline',
  'DISC-320',
  'DISC-390',
  'DISC-fine-1440',
  'DISC-density-host',
  'DISC-transcript',
  'DISC-no-detail',
  'ESC-ordinary-assistant-first',
  'ESC-ordinary-modal-first',
  'ESC-sheet',
  'ESC-modal-first-close',
  'ESC-assistant-first-close',
  'ESC-panel-focus',
  'ESC-page-focus',
  'ESC-mod-j',
  'ESC-nested',
  'ESC-dirty-guard',
  'ESC-authority-immediate',
  'ESC-authority-settled',
  'ESC-popover-fallback',
  'ESC-modal-selector-fallback',
  'ESC-focus-redirect',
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
