import { describe, it, expect } from 'vitest';
import { assertPrincipalPostgresReport } from './principal-postgres-contract';
import { nativePostgresAdmissions } from './native-postgres-manifest';
const admissions = nativePostgresAdmissions('principal');
const complete = () => {
  const testResults = admissions.map((admission) => ({
    name: `/fixture/${admission.file}`,
    status: 'passed',
    assertionResults: admission.requiredBehaviors.map((fullName) => ({
      status: 'passed',
      fullName,
    })),
  }));
  const total = testResults.reduce((n, row) => n + row.assertionResults.length, 0);
  return {
    success: true,
    numTotalTests: total,
    numPassedTests: total,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numRuntimeErrorTestSuites: 0,
    testResults,
  };
};
describe('principal native evidence gate', () => {
  it('AC-F1-R1-A complete aggregate contains the frozen two files and all 18 unique behaviors', () => {
    const report = complete();
    expect(assertPrincipalPostgresReport(report)).toEqual({ files: 2, passed: 18, skipped: 0 });
    expect(admissions.map((a) => a.minimumAssertions).sort((a, b) => a - b)).toEqual([8, 10]);
    const names = report.testResults.flatMap((r) => r.assertionResults.map((a) => a.fullName));
    expect(names).toHaveLength(18);
    expect(new Set(names).size).toBe(18);
    expect(names.filter((n) => n.startsWith('gateway session authority L'))).toHaveLength(8);
  });
  it.each(['missing', 'renamed', 'skipped', 'duplicate'] as const)(
    'AC-F1-R1-C refuses %s L1 behavior from a valid aggregate',
    (kind) => {
      const report = complete();
      expect(assertPrincipalPostgresReport(report)).toEqual({ files: 2, passed: 18, skipped: 0 });
      const row = report.testResults.find((r) =>
        r.name.endsWith('/gateway-session-authority.sql.integration.test.ts'),
      );
      if (!row) throw new Error('Missing L1 admission');
      if (kind === 'missing') {
        row.assertionResults.pop();
        report.numTotalTests--;
        report.numPassedTests--;
      }
      if (kind === 'renamed') row.assertionResults[0].fullName += ' renamed';
      if (kind === 'skipped') row.assertionResults[0].status = 'pending';
      if (kind === 'duplicate') row.assertionResults[1].fullName = row.assertionResults[0].fullName;
      expect(() => assertPrincipalPostgresReport(report)).toThrow(
        kind === 'renamed'
          ? 'Native behavior missing'
          : kind === 'duplicate'
            ? 'Native fixture repeats a behavior name'
            : 'Native fixture incomplete',
      );
    },
  );
  it('accepts every declared suite with consistent nonempty passed assertions', () => {
    expect(assertPrincipalPostgresReport(complete())).toEqual({
      files: admissions.length,
      passed: complete().numTotalTests,
      skipped: 0,
    });
  });
  it.each([
    'missing',
    'duplicate',
    'empty',
    'skipped',
    'runtime-error',
    'totals',
    'failed',
  ] as const)('refuses %s evidence', (kind) => {
    const report = complete();
    expect(assertPrincipalPostgresReport(report)).toEqual({ files: 2, passed: 18, skipped: 0 });
    if (kind === 'missing') report.testResults.pop();
    if (kind === 'duplicate') report.testResults[1] = report.testResults[0];
    if (kind === 'empty') report.testResults[0].assertionResults = [];
    if (kind === 'skipped') report.testResults[0].assertionResults[0].status = 'pending';
    if (kind === 'runtime-error') report.numRuntimeErrorTestSuites = 1;
    if (kind === 'totals') report.numTotalTests = report.numPassedTests = 3;
    if (kind === 'failed') report.testResults[0].status = 'failed';
    const diagnostic =
      kind === 'missing'
        ? 'principal native lane must include every admitted file exactly once'
        : kind === 'runtime-error'
          ? 'principal native lane failed, skipped, empty or incomplete'
          : kind === 'totals'
            ? 'Native assertion totals disagree'
            : 'Native fixture incomplete';
    expect(() => assertPrincipalPostgresReport(report)).toThrow(diagnostic);
  });
});
