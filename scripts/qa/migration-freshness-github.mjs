// This adapter runs only from a trusted master checkout. Candidate code runs
// in a different job and receives no status-writing permissions.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { canonicalDeployment, classifyReplay, context, currentReceipt, pinMerge, planRecovery, settleRecovery } from './migration-freshness.mjs';

const repo = 'NikolasP98/minion_hub';
const root = `repos/${repo}`;
const env = 'Production – minion-hub';
const sha = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function get(path, paginate = false) {
  const flags = paginate ? ['--paginate', '--slurp'] : [];
  const result = JSON.parse(execFileSync('gh', ['api', '--method', 'GET', ...flags, `${root}/${path}`], { encoding: 'utf8' }));
  return paginate ? result.flat() : result;
}

function canonicalReceipt() {
  const deployments = get(`deployments?environment=${encodeURIComponent(env)}&per_page=100`, true);
  const deployment = canonicalDeployment(deployments);
  return deployment ? currentReceipt(deployments, get(`deployments/${deployment.id}/statuses?per_page=100`, true)) : null;
}

function loadPin(number) {
  const pr = get(`pulls/${number}`);
  if (pr.state !== 'open' || pr.base?.ref !== 'master') return null;
  const master = get('git/ref/heads/master').object.sha;
  let merge = null;
  try {
    if (sha(pr.merge_commit_sha)) merge = get(`git/commits/${pr.merge_commit_sha}`);
  } catch {
    // GitHub can advertise a test merge before its commit is readable.
    process.stderr.write('The current test merge is temporarily unavailable.\n');
  }
  let receipt = null;
  let sourceOnMaster = false;
  try {
    receipt = canonicalReceipt();
    if (receipt && sha(master)) {
      const compare = get(`compare/${receipt.source}...${master}`);
      sourceOnMaster = ['ahead', 'identical'].includes(compare.status);
    }
  } catch {
    // A missing or unreadable current receipt can only produce pending.
    process.stderr.write('Canonical deployment metadata is temporarily unavailable.\n');
    receipt = null;
  }
  const pin = pinMerge({ pr, merge, master, receipt, sourceOnMaster });
  if (!pin || pin.merge) return pin;

  // The server-owned ref independently identifies this PR's test merge.
  // It can authorize pending on that commit, never replay or success without
  // the commit object and verified current parents.
  try {
    const ref = get(`git/ref/pull/${number}/merge`);
    const fallback = ref.object?.sha;
    if (ref.ref === `refs/pull/${number}/merge` && ref.object?.type === 'commit' &&
        sha(fallback) && fallback !== pin.head && fallback !== pin.base) {
      return { ...pin, pendingMerge: fallback };
    }
  } catch {
    // Continue with the explicit admission hold.
  }
  process.stderr.write('No verified PR test merge is readable. Hold admission until metadata recovers.\n');
  return pin;
}

function lastStatus(target) {
  if (!target) return null;
  const existing = get(`commits/${target}/statuses?per_page=100`, true)
    .find((entry) => entry.context === context);
  return existing ? { ...existing, sha: target } : null;
}

function writeStatus(status) {
  if (!status) return;
  const { sha: target, ...payload } = status;
  if (!sha(target)) throw new Error('Invalid target SHA for migration freshness status');
  payload.target_url = `https://github.com/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
  let posted;
  try {
    posted = JSON.parse(execFileSync('gh', ['api', '--method', 'POST', `${root}/statuses/${target}`, '--input', '-'], {
      encoding: 'utf8', input: JSON.stringify(payload),
    }));
  } catch {
    throw new Error('Cannot publish migration freshness status. Hold admission until GitHub status is writable.');
  }
  if (posted.creator?.login !== 'github-actions[bot]' || posted.creator.id !== 41898282 || posted.context !== context) {
    throw new Error('Unexpected migration freshness status producer or context. Hold admission.');
  }
  process.stdout.write(`${posted.state} ${posted.context} ${target} from ${posted.creator.login}\n`);
}

function publishIfChanged(status) {
  if (!status) return false;
  const previous = lastStatus(status.sha);
  if (status.state === previous?.state && status.description === previous.description &&
      previous.creator?.login === 'github-actions[bot]' && previous.creator.id === 41898282) return false;
  writeStatus(status);
  return true;
}

function writeOutputs(entries) {
  appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(entries).map(([name, value]) => `${name}=${value}\n`).join(''));
}

const [command, raw] = process.argv.slice(2);
if (process.env.GITHUB_REPOSITORY !== repo || process.env.GITHUB_REF !== 'refs/heads/master') {
  throw new Error('Migration freshness publisher must run from the trusted Hub master context');
}

if (command === 'list') {
  const signal = process.env.SIGNAL_SOURCE;
  if (signal && canonicalReceipt()?.source !== signal) {
    writeOutputs({ prs: '[]', present: false });
    process.exit(0);
  }
  const prs = raw === '' ? get('pulls?state=open&base=master&per_page=100', true).map(({ number }) => number) : [Number(raw)];
  if (prs.some((number) => !Number.isSafeInteger(number) || number <= 0)) throw new Error('Invalid PR number');
  writeOutputs({ prs: JSON.stringify(prs), present: prs.length > 0 });
} else if (command === 'prepare') {
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error('Invalid PR number');
  const pin = loadPin(number);
  const status = lastStatus(pin?.merge ?? pin?.pendingMerge);
  const action = planRecovery(pin, status, Date.now());
  writeStatus(action.status);
  writeOutputs({
    qualify: action.run,
    pin: JSON.stringify(pin),
    receipt: pin?.receipt ? `${pin.receipt.deployment}:${pin.receipt.status}:${pin.receipt.source}` : '',
  });
} else if (command === 'settle') {
  // The caller passes this pin from the trusted prepare job, not from the
  // candidate runner. GitHub's job conclusion is the only success signal.
  const pin = JSON.parse(raw);
  const live = loadPin(pin.number);
  const verdict = classifyReplay({
    result: process.env.REPLAY_RESULT,
    incompatible: process.env.REPLAY_INCOMPATIBLE,
    sqlstate: process.env.REPLAY_SQLSTATE,
  });
  const action = settleRecovery(pin, live, verdict);
  if (live && pin.merge && pin.merge !== live.merge && pin.merge !== action.status?.sha) {
    publishIfChanged(settleRecovery(pin, pin, 'transient').status);
  }
  if (publishIfChanged(action.status) && action.status.state === 'success') {
    // Admission re-reads the tuple because GitHub provides no atomic
    // compare-and-publish operation across deployments and PR statuses.
    let after;
    try {
      after = loadPin(pin.number);
    } catch (error) {
      writeStatus(settleRecovery(pin, pin, 'transient').status);
      throw error;
    }
    const observed = settleRecovery(pin, after, 'compatible').status;
    if (after && observed?.state !== 'success') {
      if (observed?.sha !== pin.merge) writeStatus(settleRecovery(pin, pin, 'transient').status);
      publishIfChanged(observed);
    }
  }
} else {
  throw new Error('Unknown migration freshness command');
}
