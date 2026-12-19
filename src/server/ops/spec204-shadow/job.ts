/**
 * `spec204-shadow-compare` commands. The call path is fixed by spec 204 step 2.1:
 * approved immutable export -> pure normalization -> candidate transaction -> comparison
 * -> private receipt. Every refusal before the candidate write happens before a client
 * exists; failures after it still leave a receipt that says what is missing.
 */
import {
  advancementStatus,
  buildReceipt,
  normalizeExport,
  parseAliasKey,
  parseExport,
  parseManifest,
  resolveDestination,
  ShadowRefusal,
  summaryLine,
  type CandidateState,
  type Receipt,
  type RefusalCode,
  type SourceExport,
  type WriteSummary,
} from './contract';
import {
  connectCandidate,
  provisionCandidate,
  readCandidate,
  readMarkers,
  readReceipt,
  readStopGate,
  revokeCandidate,
  runDirectory,
  writeMarker,
  writeReceipt,
  writeSnapshot,
  type Connect,
} from './storage';

export const COMMANDS = [
  'provision',
  'run',
  'compare',
  'stop',
  'discard',
  'expire',
  'status',
] as const;
export type Command = (typeof COMMANDS)[number];

export interface JobInput {
  command: Command;
  manifestText: string;
  registryText: string;
  exportTexts: string[];
  env: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  connect?: Connect;
}
export interface JobResult {
  exitCode: 0 | 1 | 2;
  code: string;
  receipt: Receipt | null;
  reasons: string[];
  summary: string;
}

const refused = (command: Command, code: string): JobResult => ({
  exitCode: 2,
  code,
  receipt: null,
  reasons: [],
  summary: summaryLine(command, null, code),
});

export async function runJob(input: JobInput): Promise<JobResult> {
  const { command } = input;
  const now = input.now ?? Date.now;
  const connect = input.connect ?? connectCandidate;
  try {
    const manifest = parseManifest(input.manifestText);
    const destination = resolveDestination(manifest.destination, input.registryText, input.env);
    const directory = runDirectory(destination.receiptRoot, manifest.cohort, manifest.runId);
    const markers = readMarkers(directory);
    const expired = now() >= Date.parse(manifest.expiresAt);
    const at = new Date(now()).toISOString();
    const done = (code: string, reasons: string[] = [], exitCode: 0 | 1 = 0): JobResult => ({
      exitCode,
      code,
      receipt: null,
      reasons,
      summary: summaryLine(command, null, code),
    });

    if (command === 'status') {
      // Any failure to read the gate fails closed.
      const gate = await readStopGate(destination, connect).catch(() => 'unreadable' as const);
      const status = advancementStatus(readReceipt(directory), markers, now(), gate);
      return done(
        status.eligible ? 'eligible' : 'not-eligible',
        status.reasons,
        status.eligible ? 0 : 1,
      );
    }
    if (command === 'stop' || command === 'discard') {
      // The marker lands first: an in-flight write checks it before committing.
      writeMarker(directory, command, at);
      await revokeCandidate(destination, command === 'discard', connect);
      return done(command === 'stop' ? 'stopped' : 'discarded');
    }
    if (command === 'expire') {
      if (!expired) throw new ShadowRefusal('not-expired');
      writeMarker(directory, 'expired', at);
      await revokeCandidate(destination, true, connect);
      return done('expired');
    }

    if (expired || markers.includes('expired')) throw new ShadowRefusal('run-expired');
    if (markers.includes('discard')) throw new ShadowRefusal('run-discarded');
    if (markers.includes('stop')) throw new ShadowRefusal('run-stopped');
    if (command === 'provision') {
      await provisionCandidate(destination, manifest.expiresAt, connect);
      return done('provisioned');
    }

    const aliasKey = parseAliasKey(input.env.SPEC204_SHADOW_ALIAS_KEY);
    if (input.exportTexts.length === 0) throw new ShadowRefusal('export-invalid');
    const exports = input.exportTexts
      .map((text) => parseExport(text, manifest))
      .sort((a, b) => a.sourceStore.localeCompare(b.sourceStore) || a.sequence - b.sequence);

    const writes: WriteSummary[] = [];
    let error: RefusalCode | null = null;
    if (command === 'run') {
      for (const source of exports) {
        try {
          const { records } = normalizeExport(source, manifest.orgs);
          const stopped = () => readMarkers(directory).length > 0;
          writes.push(await writeSnapshot(destination, source, records, stopped, connect));
        } catch (caught) {
          if (!(caught instanceof ShadowRefusal)) throw caught;
          error = caught.code;
          break;
        }
      }
    }
    // A stopped or discarded run keeps its last receipt; its record ends eligibility. The
    // stop may surface here as a terminated session rather than as 'run-stopped'.
    if (error === 'run-stopped' || readMarkers(directory).length > 0)
      return refused(command, 'run-stopped');

    let candidate: CandidateState | null = null;
    try {
      candidate = await readCandidate(destination, connect);
    } catch (caught) {
      if (!(caught instanceof ShadowRefusal)) throw caught;
      // The candidate's own gate says stopped: keep the last receipt, write no new one.
      if (caught.code === 'run-stopped') return refused(command, 'run-stopped');
      error ??= caught.code;
    }
    const latest = new Map<string, SourceExport>();
    for (const source of exports) latest.set(source.sourceStore, source);
    const receipt = buildReceipt({
      manifest,
      destination: destination.id,
      exports: [...latest.values()],
      candidate,
      writes,
      error,
      now: now(),
      aliasKey,
    });
    writeReceipt(directory, receipt);
    const code = error ?? (receipt.status === 'complete' ? 'complete' : 'findings');
    return {
      exitCode: error ? 2 : receipt.status === 'complete' ? 0 : 1,
      code,
      receipt,
      reasons: [],
      summary: summaryLine(command, receipt, code),
    };
  } catch (caught) {
    // Unknown errors are reported by class only: their text may hold connection details.
    return refused(command, caught instanceof ShadowRefusal ? caught.code : 'internal-error');
  }
}
