import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { verifyIdentity } from '@minion-stack/workforce-client/identity-jwt';

/** Read-only synthetic backend; unknown paths fail rather than masquerading as empty data. */
export async function startPluginProofWorkforce(orgIds: readonly string[]) {
  const secret = randomBytes(32).toString('hex');
  const requests: Array<{ companyId: string; path: string; status: number }> = [];
  const server = createServer(async (request, response) => {
    const path = new URL(request.url!, 'http://127.0.0.1').pathname;
    let companyId = '';
    let status = 200;
    let value: unknown;
    try {
      assert.equal(request.method, 'GET', 'Workforce fixture is read-only');
      const token = request.headers['x-hub-identity'];
      assert.equal(typeof token, 'string', 'signed Hub identity');
      const claims = await verifyIdentity({ secret, token: token as string });
      assert(claims.companyId && orgIds.includes(claims.companyId));
      companyId = claims.companyId;
      const companyPath = `/api/companies/${companyId}`;
      const suffix = path.startsWith(companyPath) ? path.slice(companyPath.length) : null;
      if (suffix === '') {
        value = {
          id: companyId,
          name: 'Synthetic W0 Workforce',
          status: 'active',
          issuePrefix: 'SYN',
          issueCounter: 0,
          budgetMonthlyCents: 10000,
          spentMonthlyCents: 0,
          requireBoardApprovalForNewAgents: true,
          feedbackDataSharingEnabled: false,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        };
      } else if (suffix === '/dashboard') {
        value = {
          companyId,
          agents: { active: 0, running: 0, paused: 0, error: 0 },
          tasks: { open: 0, inProgress: 0, blocked: 0, done: 0 },
          costs: { monthSpendCents: 0, monthBudgetCents: 10000, monthUtilizationPercent: 0 },
          pendingApprovals: 0,
          budgets: { activeIncidents: 0, pendingApprovals: 0, pausedAgents: 0, pausedProjects: 0 },
        };
      } else if (suffix === '/sidebar-badges') {
        value = { approvals: 0, inbox: 0, failedRuns: 0, joinRequests: 0 };
      } else if (suffix === '/costs/kpis') {
        value = {
          todayCents: 0,
          last7Cents: 0,
          monthCents: 0,
          projectedMonthEndCents: 0,
          budgetCents: 10000,
        };
      } else if (suffix === '/reliability/heatmap') {
        value = {
          agents: [],
          cells: {},
          hourLabels: Array.from({ length: 24 }, (_, hour) => hour),
        };
      } else if (
        suffix !== null &&
        [
          '/agents',
          '/org',
          '/activity',
          '/issues',
          '/approvals',
          '/goals',
          '/inbox',
          '/projects',
          '/portfolios',
          '/costs/by-agent',
          '/costs/by-provider',
          '/costs/trend',
        ].includes(suffix)
      ) {
        value = [];
      } else if (/^\/api\/agents\/[^/]+\/runs$/.test(path)) {
        value = [];
      } else {
        status = 501;
        value = { error: 'unmodelled_synthetic_workforce_route' };
      }
    } catch {
      status = 403;
      value = { error: 'synthetic_workforce_scope_refused' };
    }
    requests.push({ companyId, path, status });
    response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    secret,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
